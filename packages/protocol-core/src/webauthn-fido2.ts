// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Hardware FIDO2 / Biometric Passkey WebAuthn DecisionReceipt Verification
 * (`scheme: 'webauthn-fido2-es256'` — Open Protocol v2.0 / `AO-29C`).
 *
 * Enforces physical human presence (`UP=1`), optional biometric/PIN user verification
 * (`UV=1`), strict Relying Party ID hash (`sha256(expectedRpId)`), challenge binding
 * (`base64url(sha256(payload_digest))`), monotonic `signCount` anti-cloning, and
 * P-256 ECDSA signature verification over `authenticatorData || sha256(clientDataJSON)`.
 */

import {
  createHash,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from 'node:crypto';
import {
  computeDecisionReceiptPayloadDigest,
  type DecisionReceiptPayload,
} from './decision-receipts.js';

export const WEBAUTHN_FIDO2_SCHEME = 'webauthn-fido2-es256' as const;

export const WEBAUTHN_RP_ID_MISMATCH_CODE = 'WEBAUTHN_RP_ID_MISMATCH' as const;
export const WEBAUTHN_UP_REQUIRED_CODE = 'WEBAUTHN_UP_REQUIRED' as const;
export const WEBAUTHN_UV_REQUIRED_CODE = 'WEBAUTHN_UV_REQUIRED' as const;
export const WEBAUTHN_CHALLENGE_MISMATCH_CODE = 'WEBAUTHN_CHALLENGE_MISMATCH' as const;
export const WEBAUTHN_ORIGIN_MISMATCH_CODE = 'WEBAUTHN_ORIGIN_MISMATCH' as const;
export const WEBAUTHN_SIGN_COUNT_ROLLBACK_CODE = 'WEBAUTHN_SIGN_COUNT_ROLLBACK' as const;
export const WEBAUTHN_SIGNATURE_INVALID_CODE = 'WEBAUTHN_SIGNATURE_INVALID' as const;
export const WEBAUTHN_UNTRUSTED_KEY_CODE = 'WEBAUTHN_UNTRUSTED_KEY' as const;

export interface WebAuthnFido2DecisionReceipt {
  schema_version: '2.0';
  payload: DecisionReceiptPayload;
  payload_digest: string;
  signer: {
    scheme: typeof WEBAUTHN_FIDO2_SCHEME;
    credentialIdBase64Url: string;
    publicKeyPem: string;
    rpId: string;
  };
  assertion: {
    authenticatorDataBase64Url: string;
    clientDataJsonBase64Url: string;
    signatureBase64Url: string; // DER-encoded P-256 ECDSA signature per W3C WebAuthn
  };
}

export function computeWebAuthnChallenge(payloadDigestHex: string): string {
  return createHash('sha256').update(payloadDigestHex, 'utf8').digest('base64url');
}

export function buildWebAuthnAuthenticatorData(params: {
  rpId: string;
  userPresent: boolean;
  userVerified: boolean;
  signCount: number;
}): Buffer {
  const rpIdHash = createHash('sha256').update(params.rpId, 'utf8').digest();
  let flags = 0;
  if (params.userPresent) flags |= 0x01;
  if (params.userVerified) flags |= 0x04;
  const counterBuf = Buffer.alloc(4);
  counterBuf.writeUInt32BE(params.signCount >>> 0, 0);
  return Buffer.concat([rpIdHash, Buffer.from([flags]), counterBuf]);
}

export function signWebAuthnFido2DecisionReceipt(input: {
  payload: DecisionReceiptPayload;
  privateKey: KeyObject;
  publicKey: KeyObject;
  credentialIdBase64Url: string;
  rpId: string;
  origin: string;
  signCount: number;
  userPresent?: boolean;
  userVerified?: boolean;
}): WebAuthnFido2DecisionReceipt {
  const payloadDigest = computeDecisionReceiptPayloadDigest(input.payload);
  const challenge = computeWebAuthnChallenge(payloadDigest);
  const authenticatorData = buildWebAuthnAuthenticatorData({
    rpId: input.rpId,
    userPresent: input.userPresent ?? true,
    userVerified: input.userVerified ?? true,
    signCount: input.signCount,
  });
  const clientDataObj = {
    type: 'webauthn.get',
    challenge,
    origin: input.origin,
    crossOrigin: false,
  };
  const clientDataBuf = Buffer.from(JSON.stringify(clientDataObj), 'utf8');
  const clientDataHash = createHash('sha256').update(clientDataBuf).digest();
  const signedData = Buffer.concat([authenticatorData, clientDataHash]);
  const signature = cryptoSign('sha256', signedData, input.privateKey);

  return {
    schema_version: '2.0',
    payload: input.payload,
    payload_digest: payloadDigest,
    signer: {
      scheme: WEBAUTHN_FIDO2_SCHEME,
      credentialIdBase64Url: input.credentialIdBase64Url,
      publicKeyPem: input.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      rpId: input.rpId,
    },
    assertion: {
      authenticatorDataBase64Url: authenticatorData.toString('base64url'),
      clientDataJsonBase64Url: clientDataBuf.toString('base64url'),
      signatureBase64Url: signature.toString('base64url'),
    },
  };
}

export interface VerifyWebAuthnFido2Options {
  expectedRpId: string;
  expectedOrigin?: string;
  expectedTermsDigest?: string;
  trustedPublicKeyPems?: string[];
  requireUserVerification?: boolean;
  previousSignCount?: number;
}

export interface VerifyWebAuthnFido2Result {
  valid: boolean;
  code?: string;
  reason?: string;
  signCount?: number;
  userPresent?: boolean;
  userVerified?: boolean;
}

export function verifyWebAuthnFido2DecisionReceipt(
  receipt: WebAuthnFido2DecisionReceipt,
  options: VerifyWebAuthnFido2Options,
): VerifyWebAuthnFido2Result {
  if (!receipt || receipt.signer?.scheme !== WEBAUTHN_FIDO2_SCHEME) {
    return { valid: false, code: WEBAUTHN_SIGNATURE_INVALID_CODE, reason: 'Invalid WebAuthn FIDO2 receipt scheme.' };
  }

  const expectedDigest = computeDecisionReceiptPayloadDigest(receipt.payload);
  if (receipt.payload_digest !== expectedDigest) {
    return { valid: false, code: WEBAUTHN_SIGNATURE_INVALID_CODE, reason: 'DecisionReceipt payload_digest mismatch.' };
  }
  if (options.expectedTermsDigest && receipt.payload.terms_digest !== options.expectedTermsDigest) {
    return { valid: false, code: WEBAUTHN_CHALLENGE_MISMATCH_CODE, reason: 'terms_digest mismatch.' };
  }
  if (options.trustedPublicKeyPems && options.trustedPublicKeyPems.length > 0) {
    const norm = receipt.signer.publicKeyPem.trim();
    if (!options.trustedPublicKeyPems.some((p) => p.trim() === norm)) {
      return { valid: false, code: WEBAUTHN_UNTRUSTED_KEY_CODE, reason: 'WebAuthn public key not in trusted pin list.' };
    }
  }

  const authData = Buffer.from(receipt.assertion.authenticatorDataBase64Url, 'base64url');
  if (authData.length < 37) {
    return { valid: false, code: WEBAUTHN_SIGNATURE_INVALID_CODE, reason: 'authenticatorData shorter than 37 bytes.' };
  }
  const rpIdHash = authData.subarray(0, 32);
  const expectedRpIdHash = createHash('sha256').update(options.expectedRpId, 'utf8').digest();
  if (!rpIdHash.equals(expectedRpIdHash)) {
    return { valid: false, code: WEBAUTHN_RP_ID_MISMATCH_CODE, reason: `RP ID hash mismatch for "${options.expectedRpId}".` };
  }

  const flags = authData[32];
  const userPresent = (flags & 0x01) !== 0;
  const userVerified = (flags & 0x04) !== 0;
  const signCount = authData.readUInt32BE(33);

  if (!userPresent) {
    return { valid: false, code: WEBAUTHN_UP_REQUIRED_CODE, reason: 'WebAuthn UP (User Present) flag is not set.', signCount, userPresent, userVerified };
  }
  if ((options.requireUserVerification ?? true) && !userVerified) {
    return { valid: false, code: WEBAUTHN_UV_REQUIRED_CODE, reason: 'WebAuthn UV (Biometric/PIN User Verified) flag is required.', signCount, userPresent, userVerified };
  }
  if (options.previousSignCount !== undefined && signCount <= options.previousSignCount) {
    return {
      valid: false,
      code: WEBAUTHN_SIGN_COUNT_ROLLBACK_CODE,
      reason: `Authenticator signCount rollback detected (${signCount} <= ${options.previousSignCount}).`,
      signCount,
      userPresent,
      userVerified,
    };
  }

  const clientDataBuf = Buffer.from(receipt.assertion.clientDataJsonBase64Url, 'base64url');
  let clientData: { type?: string; challenge?: string; origin?: string };
  try {
    clientData = JSON.parse(clientDataBuf.toString('utf8'));
  } catch {
    return { valid: false, code: WEBAUTHN_SIGNATURE_INVALID_CODE, reason: 'Malformed clientDataJSON.' };
  }
  if (clientData.type !== 'webauthn.get') {
    return { valid: false, code: WEBAUTHN_CHALLENGE_MISMATCH_CODE, reason: `Unexpected clientData.type: ${clientData.type}` };
  }
  const expectedChallenge = computeWebAuthnChallenge(expectedDigest);
  if (clientData.challenge !== expectedChallenge) {
    return { valid: false, code: WEBAUTHN_CHALLENGE_MISMATCH_CODE, reason: 'clientDataJSON challenge does not match payload_digest.' };
  }
  if (options.expectedOrigin && clientData.origin !== options.expectedOrigin) {
    return { valid: false, code: WEBAUTHN_ORIGIN_MISMATCH_CODE, reason: `Origin mismatch (${clientData.origin} !== ${options.expectedOrigin}).` };
  }

  const clientDataHash = createHash('sha256').update(clientDataBuf).digest();
  const signedData = Buffer.concat([authData, clientDataHash]);
  let sigOk = false;
  try {
    const pubKey = createPublicKey(receipt.signer.publicKeyPem);
    sigOk = cryptoVerify('sha256', signedData, pubKey, Buffer.from(receipt.assertion.signatureBase64Url, 'base64url'));
  } catch {
    sigOk = false;
  }
  if (!sigOk) {
    return { valid: false, code: WEBAUTHN_SIGNATURE_INVALID_CODE, reason: 'WebAuthn ES256 signature verification failed.', signCount, userPresent, userVerified };
  }

  return { valid: true, signCount, userPresent, userVerified };
}
