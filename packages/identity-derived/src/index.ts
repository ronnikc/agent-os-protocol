// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

export {
  CONCORDIUM_MAINNET_GENESIS_PREFIX,
  CONCORDIUM_TESTNET_GENESIS_PREFIX,
  TRUST_QUALITY_RANK,
  assertNoPiiInVerdict,
  meetsTrustQuality,
  validateGenesisNetworkRef,
  type OriginPresentationRequest,
  type OriginVerificationVerdict,
  type OriginWalletId,
  type TrustQuality,
  type ValidatedNetworkRef,
  type VerdictStatus,
  type VerificationEnvironment,
  type WalletCapabilityProfile,
  type WalletProofFormat,
} from './contracts.js';

export {
  issueTestSdJwtVc,
  jwkThumbprint,
  verifySdJwtVc,
  type CachedStatusListSnapshot,
  type TrustedSdJwtIssuer,
  type VerifiedSdJwtResult,
  type VerifySdJwtOptions,
} from './sd-jwt-verifier.js';

export {
  ALLOWED_EUDI_PREDICATES,
  EudiOid4vpVerifier,
  type EudiOid4vpCallbackResult,
  type EudiOid4vpPresentationRequest,
  type EudiOid4vpRequestResult,
  type EudiOid4vpVerifierOptions,
  type EudiPredicateAttestation,
} from './oid4vp-verifier.js';

export {
  PresentationSessionManager,
  createConcordiumIdpAdapter,
  createEudiAgeAdapter,
  createEudiPidAdapter,
  createMdlWalletAdapter,
  type OriginAdapterOutcome,
  type OriginPresentationSubmission,
  type OriginWalletAdapter,
  type PresentationSessionManagerOptions,
} from './origin-verifiers.js';

export {
  DerivedPasskeyRegistry,
  createTestWebAuthnResponse,
  derivePairwiseKeyFromPrf,
  type DerivedPasskeyAssertionResult,
  type DerivedPasskeyAttestation,
  type DerivedPasskeyRecord,
  type DerivedPasskeyRegistryOptions,
  type PasskeyAlgorithm,
  type PasskeyAssertionChallenge,
  type PasskeyEnrollmentChallenge,
  type WebAuthnResponsePayload,
} from './derived-passkey.js';

export {
  AgentDelegationManager,
  canonicalAgentActionMessage,
  createDerivedPasskeyBuyerVerifier,
  hashRequestBody,
  signAgentActionProof,
  type AgentActionProof,
  type AgentDelegationGrant,
  type AgentDelegationManagerOptions,
  type ConsentExecutionReceipt,
  type DelegationAction,
  type DelegationSpendingCap,
  type DelegationVerifyOutcome,
  type HumanConsentChoice,
} from './agent-delegations.js';

export {
  RegistryOperationTracker,
  buildCrossChainBindingMessage,
  createCanonicalRegistryCoordinates,
  fetchAndVerifyAgentCardUrl,
  signSolanaCrossChainProof,
  verifyAgentCardExactBytes,
  verifyCrossChainKeyProof,
  type CanonicalRegistryCoordinates,
  type CardByteVerificationResult,
  type CrossChainKeyProofRequest,
  type CrossChainKeyProofResult,
  type CrossChainVerifierHooks,
  type ExternalChainKind,
  type FinalizedRegistryChainRecord,
  type RegistryOperationKind,
  type RegistryOperationRecord,
  type RegistryOperationStatus,
  type RegistryOperationTrackerOptions,
} from './registry-reconciliation.js';
