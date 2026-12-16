// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Minimal browser ESM entrypoint bundled into `apps/wallet-signer/public/vendor/concordium-wallet-sdk.mjs`
 * so the isolated `wallet.agent-os-protocol.com` signing origin has ZERO third-party CDN dependencies
 * and runs under strict `script-src 'self' 'wasm-unsafe-eval'` CSP!
 */

export { generateMnemonic, validateMnemonic, mnemonicToSeedSync } from '@scure/bip39';
export { wordlist as englishWordlist } from '@scure/bip39/wordlists/english';
export { getPublicKeyAsync as getEd25519PublicKeyAsync } from '@noble/ed25519';
export {
  AccountAddress,
  AccountTransactionType,
  CcdAmount,
  ConcordiumHdWallet,
  SequenceNumber,
  TransactionExpiry,
  buildAccountSigner,
  createCredentialPayloadNoSeed,
  createIdentityRequestWithKeys,
  createIdentityRecoveryRequestWithKeys,
  getAccountAddress,
  getAccountTransactionHash,
  getCredentialDeploymentTransactionHash,
  serializeAccountTransactionForSubmission,
  serializeCredentialDeploymentPayload,
  serializeCredentialDeploymentTransactionForSubmission,
  signCredentialTransaction,
  signMessage,
  signTransaction,
  verifyMessageSignature,
} from '@concordium/web-sdk';
