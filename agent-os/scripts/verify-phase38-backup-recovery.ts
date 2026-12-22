// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 38 Sprint 38.0.2 Verification Suite:
 * Single-Purpose Unlock, Non-Mutating One-File SHA-256 Backup Verification,
 * Legacy `backupVerified: false` Handling & `credentialPublicKeys.threshold` Checks.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();

async function main(): Promise<void> {
  console.log('\n=== Phase 38 Sprint 38.0.2: Passphrase, One-File Backup Verification & Recovery ===');

  const coreUrl = pathToFileURL(join(ROOT, 'apps/wallet-signer/public/wallet-core.js')).href;
  const core = await import(coreUrl);

  // 1. Single-purpose unlock DOM contract (1 password field, current-password, show/hide, zero confirm field)
  const html = readFileSync(join(ROOT, 'apps/wallet-signer/public/index.html'), 'utf8');
  const unlockMatch = html.match(/<section[^>]*id="unlock-single-panel"[\s\S]*?<\/section>/);
  assert.ok(unlockMatch, 'unlock-single-panel section must exist');
  const unlockSection = unlockMatch[0];
  const passwordInputs = unlockSection.match(/type="password"/g) || [];
  assert.equal(passwordInputs.length, 1, 'Returning unlock panel must have exactly 1 password field (no confirm input)');
  assert.ok(unlockSection.includes('autocomplete="current-password"'), 'Unlock must support password managers');
  assert.ok(unlockSection.includes('id="btn-toggle-unlock-pass"'), 'Unlock must include show/hide toggle');
  assert.ok(unlockSection.includes('role="alert"'), 'Unlock must include inline role="alert" error');
  console.log('  [PASS] 38.0.2-1: Single-purpose returning unlock DOM contract verified');

  // 2. Seal a legacy v6.0.0 backup with `backupVerified: false` and verify non-mutating SHA-256 verification
  const passphrase = 'Phase38-Strong-Test-Passphrase!2026';
  const pubKeyHex = 'ab'.repeat(32);
  const legacyEnvelope = await core.sealIsolatedVaultEnvelope({
    plaintextPayload: {
      mnemonic: '',
      signingKeyHex: 'cd'.repeat(32),
      importedRawKey: true,
    },
    passphrase,
    iterations: 10_000, // fast deterministic CI test
    publicMetadata: {
      network: 'ccd:testnet',
      backupVerified: false, // Legacy v6.0.0 QA backup state
      ownerAccountAddress: '4ownerAddressTest1111111111111111111111111111111111',
      dedicatedAccountAddress: '4dedicatedPayerTest2222222222222222222222222222222',
      dedicatedPublicKeyHex: pubKeyHex,
      accountStatus: 'confirmed',
      recoveryMode: 'encrypted_backup_only',
    },
  });
  const rawBackupText = JSON.stringify(legacyEnvelope);
  const originalBytesHash = await core.computeBackupFileDigestHex(rawBackupText);

  const mockAccountInfoValid = {
    accountThreshold: 1,
    accountCredentials: {
      '0': {
        value: {
          contents: {
            threshold: 2, // decoy contents.threshold to prove credentialPublicKeys.threshold is checked!
            credentialPublicKeys: {
              threshold: 1,
              keys: { '0': { verifyKey: pubKeyHex } },
            },
          },
        },
      },
    },
  };

  const verified = await core.verifyBackupFileFullMatch({
    rawBackupText,
    passphrase,
    activeEnvelope: legacyEnvelope,
    walletId: 'wlt_legacy_1',
    onChainAccountInfo: mockAccountInfoValid,
    expectedNetwork: 'testnet',
  });
  assert.equal(verified.matched, true);
  assert.equal(verified.legacyUnverifiedFlag, true);
  assert.equal(verified.fileSha256Hex, originalBytesHash);
  assert.equal(verified.verificationStatus, 'verified_full');
  assert.equal(verified.authorityStatus, 'confirmed');
  assert.equal(verified.verificationRecord.walletId, 'wlt_legacy_1');
  assert.equal(verified.verificationRecord.recordKey, `wlt_legacy_1:${originalBytesHash}`);
  assert.equal(verified.verificationRecord.source, 'exact_file_sha256_and_chain_authority');
  assert.equal(JSON.stringify(legacyEnvelope), rawBackupText, 'Original backup file bytes must NEVER be mutated');
  console.log('  [PASS] 38.0.2-2: Legacy backupVerified:false verified by exact SHA-256 + chain authority without file mutation');

  // 2b. When on-chain authority is unavailable for a finalized account, verification MUST report pending (NEVER full!)
  const pendingVer = await core.verifyBackupFileFullMatch({
    rawBackupText,
    passphrase,
    activeEnvelope: legacyEnvelope,
    walletId: 'wlt_legacy_1',
    onChainAccountInfo: null,
    expectedNetwork: 'testnet',
    authorityCheckError: 'Proxy unreachable',
  });
  assert.equal(pendingVer.matched, true);
  assert.equal(pendingVer.verificationStatus, 'verified_local_authority_pending');
  assert.equal(pendingVer.authorityStatus, 'pending');
  const pendingBadge = core.resolveWalletBackupVerificationBadge(
    { walletId: 'wlt_legacy_1', envelope: legacyEnvelope, lastVerification: pendingVer.verificationRecord },
    [pendingVer.verificationRecord],
  );
  assert.equal(pendingBadge.fullVerified, false);
  assert.match(pendingBadge.label, /pending/i);
  // Full verification record rehydrates full badge for matching wallet ONLY (never leaks onto another walletId!)
  const fullBadge = core.resolveWalletBackupVerificationBadge(
    { walletId: 'wlt_legacy_1', envelope: legacyEnvelope, lastVerification: null },
    [verified.verificationRecord],
  );
  assert.equal(fullBadge.fullVerified, true);
  assert.match(fullBadge.label, /chain authority/i);
  const wrongWalletBadge = core.resolveWalletBackupVerificationBadge(
    { walletId: 'wlt_other_2', envelope: legacyEnvelope, lastVerification: null },
    [verified.verificationRecord],
  );
  assert.equal(wrongWalletBadge.verified, false);
  assert.equal(wrongWalletBadge.label, 'Backup check needed');
  console.log('  [PASS] 38.0.2-2b: Pending authority vs full verification & wallet-bound badge rehydration verified');

  // 3. Wrong passphrase & tampered publicMetadata fail-closed checks
  await assert.rejects(
    () =>
      core.verifyBackupFileFullMatch({
        rawBackupText,
        passphrase: 'Wrong-Passphrase-123456',
        activeEnvelope: legacyEnvelope,
      }),
    /VAULT_UNLOCK_FAILED/,
  );

  const tampered = structuredClone(legacyEnvelope);
  tampered.publicMetadata.ownerAccountAddress = '4attackerOwner999999999999999999999999999999999999';
  await assert.rejects(
    () =>
      core.verifyBackupFileFullMatch({
        rawBackupText: JSON.stringify(tampered),
        passphrase,
      }),
    /VAULT_METADATA_TAMPERED/,
  );
  console.log('  [PASS] 38.0.2-3: Wrong passphrase & tampered __authenticatedMeta rejected fail-closed');

  // 4. credentialPublicKeys.threshold !== 1 must fail even if contents.threshold === 1
  const mockMultiSigCred = {
    accountThreshold: 1,
    accountCredentials: {
      '0': {
        value: {
          contents: {
            threshold: 1,
            credentialPublicKeys: {
              threshold: 2,
              keys: { '0': { verifyKey: pubKeyHex } },
            },
          },
        },
      },
    },
  };
  const badThreshold = core.checkCredentialPublicKeysThreshold(mockMultiSigCred, pubKeyHex);
  assert.equal(badThreshold.ok, false);
  assert.equal(badThreshold.code, 'UNSUPPORTED_CREDENTIAL_KEY_THRESHOLD');
  console.log('  [PASS] 38.0.2-4: credentialPublicKeys.threshold === 1 enforced accurately');

  // 5. A different re-sealed backup file for the SAME account has a distinct SHA-256 and recordKey
  //    (proving exact-file binding rather than account-only flag), while original bytes stay unmodified.
  const reSealedSameAccount = await core.sealIsolatedVaultEnvelope({
    plaintextPayload: {
      mnemonic: '',
      signingKeyHex: 'cd'.repeat(32),
      importedRawKey: true,
    },
    passphrase,
    iterations: 10_000,
    publicMetadata: {
      network: 'ccd:testnet',
      backupVerified: true,
      ownerAccountAddress: '4ownerAddressTest1111111111111111111111111111111111',
      dedicatedAccountAddress: '4dedicatedPayerTest2222222222222222222222222222222',
      dedicatedPublicKeyHex: pubKeyHex,
      accountStatus: 'confirmed',
      recoveryMode: 'encrypted_backup_only',
    },
  });
  const altRawText = JSON.stringify(reSealedSameAccount);
  const altHash = await core.computeBackupFileDigestHex(altRawText);
  assert.notEqual(altHash, originalBytesHash, 'Re-sealed backup for same account MUST produce a distinct file SHA-256');
  const verifiedAlt = await core.verifyBackupFileFullMatch({
    rawBackupText: altRawText,
    passphrase,
    activeEnvelope: legacyEnvelope,
    walletId: 'wlt_legacy_1',
    onChainAccountInfo: mockAccountInfoValid,
    expectedNetwork: 'testnet',
  });
  assert.equal(verifiedAlt.matched, true);
  assert.equal(verifiedAlt.fileSha256Hex, altHash);
  assert.notEqual(
    verifiedAlt.verificationRecord.recordKey,
    verified.verificationRecord.recordKey,
    'Different files for the same account must store distinct exact-file verification keys',
  );
  assert.equal(
    await core.computeBackupFileDigestHex(rawBackupText),
    originalBytesHash,
    'Original legacy backup bytes remain completely unmodified',
  );
  console.log('  [PASS] 38.0.2-5: Distinct re-sealed file for same account bound to its own exact SHA-256; original bytes unmodified');

  // 6. Encrypted-file restore single-passphrase & pending-authority DOM contract
  const restoreFileGroupMatch = html.match(/<div[^>]*id="restore-file-group"[\s\S]*?<\/div>\s*<div[^>]*id="restore-words-group"/);
  assert.ok(restoreFileGroupMatch, 'restore-file-group container must exist in index.html');
  const restoreFileGroup = restoreFileGroupMatch[0];
  const restoreFilePassInputs = restoreFileGroup.match(/type="password"/g) || [];
  assert.equal(restoreFilePassInputs.length, 1, 'Encrypted-file restore must have exactly 1 existing-passphrase field');
  assert.ok(restoreFileGroup.includes('id="restore-file-passphrase"'), 'Encrypted-file restore passphrase input missing');
  assert.ok(restoreFileGroup.includes('autocomplete="current-password"'), 'Encrypted-file restore must use autocomplete="current-password"');
  assert.ok(restoreFileGroup.includes('id="btn-toggle-restore-file-pass"'), 'Encrypted-file restore must include reveal toggle');
  assert.ok(restoreFileGroup.includes('id="restore-file-context"'), 'Encrypted-file restore must include masked account/network context');
  assert.ok(restoreFileGroup.includes('id="restore-file-error"') && restoreFileGroup.includes('role="alert"'), 'Encrypted-file restore must announce errors via inline role="alert"');
  assert.ok(html.includes('id="section-authority-pending"') && html.includes('id="btn-retry-authority"'), 'Authority pending panel and retry button must exist');
  console.log('  [PASS] 38.0.2-6: Encrypted-file restore single-passphrase, masked context, inline alert & authority retry DOM verified');
}

main().catch((err) => {
  console.error('FAIL verify-phase38-backup-recovery:', err);
  process.exit(1);
});
