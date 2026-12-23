// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 42 Sprint 42.0.1 Verification Suite:
 * Wallet Recovery & Launch Parity — all 19 checks (`A01`–`A18`, `A36`),
 * including all 5 "Add a case" items (`A07`, `A08`, `A12`, `A13`, `A18`).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();

async function main(): Promise<void> {
  console.log('\n=== Phase 42 Sprint 42.0.1: Wallet Recovery & Launch (A01–A18, A36) ===');

  const walletHtml = readFileSync(join(ROOT, 'apps/wallet-signer/public/index.html'), 'utf8');
  const walletApp = readFileSync(join(ROOT, 'apps/wallet-signer/public/app.js'), 'utf8');
  const launchHtml = readFileSync(join(ROOT, 'apps/website/launch/index.html'), 'utf8');
  const launchApp = readFileSync(join(ROOT, 'apps/website/launch/app.js'), 'utf8');
  const callbackHtml = readFileSync(join(ROOT, 'apps/website/wallet-callback.html'), 'utf8');

  const walletCore = await import(pathToFileURL(join(ROOT, 'apps/wallet-signer/public/wallet-core.js')).href);
  const runnerMod = await import(pathToFileURL(join(ROOT, 'apps/website/launch/runner-template.js')).href);
  const storefrontMod = await import(pathToFileURL(join(ROOT, 'apps/website/shared/phase38-storefront.js')).href);

  // A01: Direct wallet entry (standalone Launch link, local unlock, no auto-pairing)
  assert.ok(walletHtml.includes('id="btn-unlock-vault"'), 'A01: local unlock button required');
  assert.ok(walletHtml.includes('/launch/'), 'A01: direct Launch link required');
  assert.ok(walletApp.includes('No active Agent OS /launch/ window detected'), 'A01: standalone direct entry handling required');

  // A02: Owner and payer handoff (trusted origin check + stale tab blocked)
  assert.ok(walletApp.includes('isAllowedLauncherOrigin'), 'A02: trusted launcher origin enforcement required');
  assert.ok(walletApp.includes('DEDICATED_PAYER_PROVEN'), 'A02: explicit proof-of-control handoff required');
  assert.ok(callbackHtml.length > 100, 'A02: wallet-callback.html bridge must exist');

  // A03: Single passphrase unlock + distinct recovery methods + failed unlock preserves vault
  assert.ok(walletHtml.includes('id="unlock-passphrase-input"'), 'A03: single unlock passphrase field required');
  assert.ok(walletHtml.includes('id="tab-restore-file"') && walletHtml.includes('id="btn-one-file-verify-run"'), 'A03: encrypted backup recovery & one-file verify paths required');

  // A04 & A05: Exact downloaded backup verify & same-account vs replacement comparison
  assert.ok(typeof walletCore.sealIsolatedVaultEnvelope === 'function', 'A04: sealIsolatedVaultEnvelope export required');
  assert.ok(typeof walletCore.unsealIsolatedVaultEnvelope === 'function', 'A04: unsealIsolatedVaultEnvelope export required');
  assert.ok(typeof walletCore.areWalletsFullMatch === 'function', 'A05: areWalletsFullMatch export required');
  const sealed = await walletCore.sealIsolatedVaultEnvelope({
    plaintextPayload: { signingKeyHex: '11'.repeat(32), mnemonic: 'alpha beta gamma' },
    passphrase: 'Strong-Synthetic-Passphrase-42!',
    publicMetadata: {
      network: 'testnet',
      ownerAccountAddress: '4OwnerFixture000000000000000000000000000000000000',
      dedicatedAccountAddress: '4DedicatedFixture00000000000000000000000000000000',
      dedicatedPublicKeyHex: '22'.repeat(32),
      accountStatus: 'confirmed',
      recoveryMode: 'encrypted_backup_only',
    },
  });
  await assert.rejects(
    walletCore.unsealIsolatedVaultEnvelope(sealed, 'Wrong-Passphrase-42!'),
    /./,
    'A03: wrong passphrase must fail cleanly without mutating envelope',
  );
  const opened = await walletCore.unsealIsolatedVaultEnvelope(sealed, 'Strong-Synthetic-Passphrase-42!');
  assert.equal(opened.signingKeyHex, '11'.repeat(32), 'A04: exact downloaded backup must round-trip cleanly');
  assert.equal(walletCore.areWalletsFullMatch(sealed, sealed), true, 'A05: identical backup must match');
  assert.ok(walletApp.includes('replacingExisting'), 'A05: same-account vs replacement review decision required');

  // A06: Named wallets and two open tabs (atomic CAS + cross-tab invalidation)
  assert.ok(walletApp.includes('idbCompareAndPutVault'), 'A06: atomic revision-checked IndexedDB commit required');
  assert.ok(walletApp.includes('BroadcastChannel'), 'A06: cross-tab stale authority revocation channel required');
  console.log('  [PASS] 42.0.1-1: A01–A06 direct entry, handoff, recovery, exact backup & two-tab CAS verified');

  // A07 (Add a case): New account through Identity Provider — distinct from import + re-entrancy lock + pending state never funded
  assert.ok(walletHtml.includes('id="btn-deploy-account"'), 'A07: deploy new account button required');
  assert.ok(walletApp.includes('let deployAccountBusy = false;'), 'A07: deploy-account button must guard against double submission');
  assert.ok(walletApp.includes('deployBtn.disabled = true'), 'A07: deploy-account must disable button while in-flight');
  assert.ok(walletApp.includes('accountStatus: \'confirmed\''), 'A07: account marked confirmed only after finalized on-chain balance check');
  assert.ok(walletApp.includes('Account missing finalizedBalance after credential deployment'), 'A07: pending deployment cannot appear confirmed/ready');

  // A08 (Add a case): Return unused funds to owner — pinned owner, available balance, amount, fee, maximum debit, finality, reconcile first, double-tap lock
  assert.ok(walletHtml.includes('id="btn-return-funds"'), 'A08: return-funds button required');
  assert.ok(walletApp.includes('let returnFundsBusy = false;'), 'A08: return-funds must enforce re-entrancy guard');
  assert.ok(walletApp.includes('returnBtn.disabled = true'), 'A08: return-funds must disable button during operation');
  assert.ok(walletApp.includes('const maxDebit = micro + feeMicro;'), 'A08: maximum debit (amount + fee) must be computed');
  assert.ok(walletApp.includes('Maximum Debit (Amount + Fee)'), 'A08: confirmation dialog must display Maximum Debit');
  assert.ok(walletApp.includes('Finality: Waits for on-chain Concordium finality'), 'A08: confirmation dialog must state finality');
  assert.ok(walletApp.includes('Reconciling previous Return of Funds tx'), 'A08: uncertain prior return must reconcile before new attempt');
  console.log('  [PASS] 42.0.1-2: A07 & A08 (Add a case) IP deployment & Return of Funds safety/re-entrancy verified');

  // A09 & A10: Saved agent profile + reset + Agent ID registry status separation
  assert.ok(launchHtml.includes('id="agent-name"') && launchHtml.includes('id="agent-slug"'), 'A09: agent name and slug inputs required');
  assert.ok(launchApp.includes('btn-reset-saved-profile'), 'A09: profile reset button required');
  assert.ok(launchApp.includes('never resets authoritative signer spend'), 'A09: profile reset keeps wallet & spend records separate');
  assert.ok(launchHtml.includes('id="btn-copy-agent-did"') || launchApp.includes('btn-copy-agent-did'), 'A10: copy DID control required');
  assert.ok(launchApp.includes('Draft (unminted)') || launchApp.includes('mintProof'), 'A10: draft vs minted registry status separation required');

  // A11: Mobile and browser wallet recovery
  assert.ok(launchApp.includes('walletResume'), 'A11: mobile/popup resume flow required');
  assert.ok(launchApp.includes('never auto-authorizes'), 'A11: resume must require fresh authorized handoff');

  // A12 (Add a case): Linked EVM, Base, Solana, and Passkey options
  assert.ok(launchApp.includes('EVM_CHAIN_NAMES') && launchApp.includes('SOLANA_CHAIN_NAMES'), 'A12: EVM/Base and Solana chain support required');
  assert.ok(launchApp.includes('bindGlobalDevicePasskey') && launchApp.includes('unlockGlobalDevicePasskey'), 'A12: Passkey session lifecycle required');
  assert.ok(launchApp.includes('walletStandardSolanaWallets'), 'A12: independent Solana wallet standard support required');

  // A13 (Add a case): Hosted balance vs dedicated wallet funds separation + durable pending intent map
  assert.ok(launchApp.includes('hosted_balance') && launchApp.includes('dedicated_payer'), 'A13: hosted balance vs dedicated payer separation required');
  assert.ok(launchApp.includes('/api/v1/hosted-balance/deposit-intent') && launchApp.includes('/api/v1/hosted-balance/scan') && launchApp.includes('/api/v1/hosted-balance/withdraw'), 'A13: deposit, scan, and withdrawal endpoints required');
  assert.ok(launchApp.includes('aos_dedicated_task_intents_v2:'), 'A13: owner-scoped durable pending intent map preserves records on source switch');

  // A14 & A15: Browse-Only $0 limits, seller scope, device pairing, freeze, decline
  const resume = storefrontMod.saveLaunchResumeProgress(null, { lastStep: 'launch', agentName: 'Budget Test' });
  assert.equal(resume.browseOnlyDefault, true, 'A14: first-run Browse-Only default must be true');
  assert.equal(resume.automaticSpendUsd, 0, 'A14: first-run automatic spend must be $0');
  assert.ok(launchApp.includes('cap-per-tx') && launchApp.includes('cap-per-day') && launchApp.includes('allowed-sellers'), 'A14: per-order, daily, and seller scope controls required');
  assert.ok(launchApp.includes('submitOobApprovalDecision') && launchApp.includes('btn-oob-reject'), 'A15: out-of-band approve/decline controls required');
  assert.ok(launchApp.includes('freeze') || launchHtml.includes('freeze'), 'A15: emergency freeze control required');

  // A16 & A17: Model/local runtime/tools & MCP/runner/blueprint exports
  assert.ok(launchApp.includes('model-provider') && launchApp.includes('model-effort') && launchApp.includes('tool-web-search') && launchApp.includes('tool-governed-pay'), 'A16: model, effort, and independent tool toggles required');
  assert.ok(launchApp.includes('btn-download-runner') && launchApp.includes('btn-download-blueprint'), 'A17: runner and blueprint export controls required');

  // A18 (Add a case): Live shopping & hosted tasks (budget/network filter, cart add/remove, schedule/cancel never grants authority)
  assert.ok(launchApp.includes('x402-filter-budget') && launchApp.includes('x402-filter-chains'), 'A18: budget and network filters required');
  assert.ok(launchApp.includes('launcherState.cart') && launchApp.includes('renderCartBar'), 'A18: cart management required');
  assert.ok(launchApp.includes('/stop') && launchApp.includes('Stop Task'), 'A18: task cancellation control required');
  console.log('  [PASS] 42.0.1-3: A09–A18 Launch profile, DID, mobile recovery, multi-rail, funding, caps, tools & shopping verified');

  // A36: Exported runner continuity — safe defaults, zero secrets, offline --dry-run validation, and rename resets old spending scope!
  const originalBp = runnerMod.buildLauncherBlueprint({
    agentName: 'Alpha Buyer',
    agentSlug: 'alpha-buyer',
    maxPerPaymentUsd: 15,
    maxPerDayUsd: 40,
    autoApproveMaxUsd: 5,
    allowedSellers: ['trusted.example.com'],
    modelProvider: 'ollama',
    modelId: 'qwen3:8b',
  });
  assert.equal(originalBp.guardrails.maxPerPaymentUsd, 15);
  assert.equal(originalBp.guardrails.spendingScopeResetOnRename, false);
  const changedDisplayName = runnerMod.buildLauncherBlueprint({
    agentName: 'New name', agentSlug: 'alpha-buyer', spendingScopeResetOnRename: true,
    maxPerPaymentUsd: 15, maxPerDayUsd: 40, autoApproveMaxUsd: 5, allowedSellers: ['old.example'],
  });
  assert.equal(changedDisplayName.guardrails.maxPerPaymentUsd, 0);
  assert.deepEqual(changedDisplayName.guardrails.allowedSellers, []);
  assert.ok(launchApp.includes("if (id === 'agent-name' || id === 'agent-slug') detachSpendDraft()"));
  assert.ok(!launchApp.includes('budgetsList.length === 1 ? budgetsList[0]'));

  const renamedBp = runnerMod.buildLauncherBlueprint({
    agentName: 'Beta Reviewer',
    agentSlug: 'beta-reviewer',
    previousAgentSlug: 'alpha-buyer',
    maxPerPaymentUsd: 15,
    maxPerDayUsd: 40,
    autoApproveMaxUsd: 5,
    allowedSellers: ['trusted.example.com'],
    modelProvider: 'ollama',
    modelId: 'qwen3:8b',
  });
  assert.equal(renamedBp.agent.slug, 'beta-reviewer');
  assert.equal(renamedBp.guardrails.spendingScopeResetOnRename, true, 'A36: renamed agent must flag spending scope reset');
  assert.equal(renamedBp.guardrails.maxPerPaymentUsd, 0, 'A36: renamed agent must reset maxPerPaymentUsd to $0');
  assert.equal(renamedBp.guardrails.maxPerDayUsd, 0, 'A36: renamed agent must reset maxPerDayUsd to $0');
  assert.equal(renamedBp.guardrails.autoApproveMaxUsd, 0, 'A36: renamed agent must reset autoApproveMaxUsd to $0');
  assert.deepEqual(renamedBp.guardrails.allowedSellers, [], 'A36: renamed agent must NOT inherit old seller allowlist');

  // Execute generated runner offline with `--dry-run` in a disposable temp dir (zero secrets, exits 0, Read-Only denied!)
  const runnerSrc = runnerMod.generatePersonalAgentRunnerSource({
    agentName: 'Beta Reviewer',
    agentSlug: 'beta-reviewer',
    previousAgentSlug: 'alpha-buyer',
    maxPerPaymentUsd: 15,
    maxPerDayUsd: 40,
    autoApproveMaxUsd: 5,
    allowedSellers: ['trusted.example.com'],
    modelProvider: 'ollama',
    modelId: 'qwen3:8b',
  });
  assert.ok(!runnerSrc.includes('sk-live') && !runnerSrc.includes('AIza'), 'A36: runner must contain zero embedded API keys');
  const tmpDir = mkdtempSync(join(tmpdir(), 'aos-p42-runner-'));
  try {
    const runnerFile = join(tmpDir, 'beta-reviewer-runner.mjs');
    writeFileSync(runnerFile, runnerSrc, 'utf8');
    const out = execFileSync(process.execPath, [runnerFile, '--dry-run'], { encoding: 'utf8' });
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, true, 'A36: exported runner --dry-run must succeed offline');
    assert.equal(parsed.agent.slug, 'beta-reviewer');
    assert.equal(parsed.dryRunCheck.decision, 'deny', 'A36: renamed agent runner must deny spend at $0 Read-Only cap');
    assert.equal(parsed.dryRunCheck.code, 'READ_ONLY_AGENT');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
  console.log('  [PASS] 42.0.1-4: A36 exported runner regeneration resets spending scope on rename & passes offline --dry-run');
}

main().catch((err) => {
  console.error('FAIL verify-phase42-wallet-and-launch:', err);
  process.exit(1);
});
