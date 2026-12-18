// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Server-Verified WebAuthn Passkey Authentication for Agent OS Protocol.
 *
 * Security invariants:
 *  - Registration MUST ONLY be invoked after proving Concordium Wallet ownership via a verified
 *    Bearer session token. The passkey credential is bound strictly to that canonical Concordium
 *    DID (`did:ccd:(mainnet|testnet):<address>`).
 *  - Login verifies real WebAuthn cryptographic assertions:
 *      1. Single-use 32-byte server challenge (90s TTL), consumed on first verify attempt.
 *      2. Exact `clientDataJSON.type`, `clientDataJSON.challenge`, and `clientDataJSON.origin`.
 *      3. `authenticatorData` RP ID SHA-256 hash match and User Present (`UP`) bit set.
 *      4. Real ECDSA P-256 (ES256), RSASSA-PKCS1-v1_5 (RS256), or Ed25519 (EdDSA) signature
 *         verification over `authenticatorData || SHA-256(clientDataJSON)` using `node:crypto`.
 *      5. Monotonic `signCount` enforcement when non-zero (cloned-authenticator defense).
 *  - On success, mints standard HMAC-signed session token(s) (`seller-studio` + optional lobby).
 *  - Shared RP ID `agent-os-protocol.com` allows one registered Passkey to sign in across
 *    `agent-os-protocol.com` (`/services/`, `/marketplace/`, `/launch/`) and
 *    `lobby.agent-os-protocol.com`.
 */

import { createHash, createPublicKey, randomBytes, randomUUID, timingSafeEqual, verify } from 'node:crypto';
import type { LobbyStore } from '../store.js';
import type { PasskeyChallenge, PasskeyCredentialRecord } from '../models.js';
import { issueSessionToken } from './identityProof.js';
import { isPlatformAdminDid, parseConcordiumAddressOrDid, type VerifiedConcordiumPrincipal } from './platform-admin.js';

const PASSKEY_CHALLENGE_TTL_MS = 90_000;
const SHARED_AGENT_OS_RP_ID = 'agent-os-protocol.com';
const MAX_CREDENTIAL_ID_LEN = 256;

export interface ResolvedRpContext {
  origin: string;
  hostname: string;
  rpId: string;
}

export function resolveWebAuthnRpContext(rawOrigin: string): ResolvedRpContext | null {
  try {
    const parsed = new URL(String(rawOrigin || '').trim());
    const hostname = parsed.hostname.toLowerCase();
    const isLocal = hostname === 'localhost' || hostname === '127.0.0.1';
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocal)) {
      return null;
    }
    const rpId =
      hostname === SHARED_AGENT_OS_RP_ID || hostname.endsWith(`.${SHARED_AGENT_OS_RP_ID}`)
        ? SHARED_AGENT_OS_RP_ID
        : hostname;
    return { origin: parsed.origin, hostname, rpId };
  } catch {
    return null;
  }
}

function decodeBase64Url(input: unknown): Buffer | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > 16_384) return null;
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(trimmed)) return null;
  const normalized = trimmed.replace(/-/g, '+').replace(/_/g, '/');
  const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  try {
    const buf = Buffer.from(normalized + pad, 'base64');
    return buf.byteLength > 0 ? buf : null;
  } catch {
    return null;
  }
}

function safeEqualUtf8(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf-8');
  const bufB = Buffer.from(b, 'utf-8');
  return bufA.byteLength === bufB.byteLength && timingSafeEqual(bufA, bufB);
}

function validateAndParseSpkiKey(spkiBuf: Buffer): {
  keyObj: ReturnType<typeof createPublicKey>;
  alg: number;
} | null {
  try {
    const keyObj = createPublicKey({ key: spkiBuf, format: 'der', type: 'spki' });
    const details = keyObj.asymmetricKeyDetails || {};
    if (keyObj.asymmetricKeyType === 'ec') {
      if (details.namedCurve !== 'prime256v1') return null;
      return { keyObj, alg: -7 };
    }
    if (keyObj.asymmetricKeyType === 'rsa') {
      if (!details.modulusLength || details.modulusLength < 2048) return null;
      return { keyObj, alg: -257 };
    }
    if (keyObj.asymmetricKeyType === 'ed25519') {
      return { keyObj, alg: -8 };
    }
    return null;
  } catch {
    return null;
  }
}

function parseAndCheckAuthenticatorData(
  authData: Buffer,
  expectedRpId: string,
): { ok: true; signCount: number; flags: number } | { ok: false; error: string } {
  if (authData.byteLength < 37) {
    return { ok: false, error: 'authenticatorData is truncated.' };
  }
  const expectedHash = createHash('sha256').update(expectedRpId, 'utf-8').digest();
  const actualHash = authData.subarray(0, 32);
  if (!timingSafeEqual(expectedHash, actualHash)) {
    return { ok: false, error: 'WebAuthn RP ID hash mismatch.' };
  }
  const flags = authData[32];
  if ((flags & 0x01) === 0) {
    return { ok: false, error: 'WebAuthn user presence (UP) flag is not set.' };
  }
  const signCount = authData.readUInt32BE(33);
  return { ok: true, signCount, flags };
}

export async function createPasskeyRegisterChallenge(
  store: LobbyStore,
  input: { principal: VerifiedConcordiumPrincipal; origin: string },
): Promise<
  | {
      ok: true;
      challengeId: string;
      challenge: string;
      rpId: string;
      rpName: string;
      user: { id: string; name: string; displayName: string };
      excludeCredentials: Array<{ id: string; type: 'public-key' }>;
      expiresAt: number;
    }
  | { ok: false; status: number; code: string; error: string }
> {
  const rp = resolveWebAuthnRpContext(input.origin);
  if (!rp) {
    return { ok: false, status: 400, code: 'PASSKEY_INVALID_ORIGIN', error: 'Invalid or non-HTTPS origin for Passkey registration.' };
  }
  const challengeBytes = randomBytes(32);
  const challenge = challengeBytes.toString('base64url');
  const expiresAt = Date.now() + PASSKEY_CHALLENGE_TTL_MS;
  const record: PasskeyChallenge = {
    id: `pkc_${randomUUID()}`,
    kind: 'register',
    challenge,
    origin: rp.origin,
    rp_id: rp.rpId,
    owner_did: input.principal.canonicalDid,
    network: input.principal.network,
    account: input.principal.address,
    expires_at: expiresAt,
  };
  await store.savePasskeyChallenge(record);
  const existing = await store.listPasskeyCredentialsByOwner(input.principal.canonicalDid);
  const shortAddr = `${input.principal.address.slice(0, 8)}...${input.principal.address.slice(-6)}`;
  // WebAuthn §5.4.3 requires user.id <= 64 bytes (did:ccd:mainnet:<50-char> is 66 bytes in UTF-8!).
  // Use a deterministic 32-byte SHA-256 opaque handle derived from the canonical DID.
  const userHandle = createHash('sha256').update(input.principal.canonicalDid, 'utf-8').digest().toString('base64url');
  return {
    ok: true,
    challengeId: record.id,
    challenge,
    rpId: rp.rpId,
    rpName: 'Agent OS Protocol',
    user: {
      id: userHandle,
      name: input.principal.canonicalDid,
      displayName: `Agent OS (${shortAddr})`,
    },
    excludeCredentials: existing.map((c) => ({ id: c.credential_id, type: 'public-key' as const })),
    expiresAt,
  };
}

export async function verifyPasskeyRegistration(
  store: LobbyStore,
  input: {
    principal: VerifiedConcordiumPrincipal;
    origin: string;
    challengeId: string;
    credentialId: string;
    clientDataJSON: string;
    publicKeySpki: string;
    authenticatorData?: string;
    label?: string;
  },
): Promise<
  | { ok: true; credential: Omit<PasskeyCredentialRecord, 'public_key_spki'> }
  | { ok: false; status: number; code: string; error: string }
> {
  const pending = await store.consumePasskeyChallenge(String(input.challengeId || '').trim());
  if (!pending || pending.kind !== 'register') {
    return { ok: false, status: 401, code: 'PASSKEY_CHALLENGE_INVALID', error: 'Passkey registration challenge is missing or expired.' };
  }
  if (Date.now() > pending.expires_at) {
    return { ok: false, status: 401, code: 'PASSKEY_CHALLENGE_EXPIRED', error: 'Passkey registration challenge expired.' };
  }
  if (pending.owner_did !== input.principal.canonicalDid) {
    return { ok: false, status: 403, code: 'PASSKEY_OWNER_MISMATCH', error: 'Passkey registration challenge does not belong to the active wallet session.' };
  }
  const rp = resolveWebAuthnRpContext(input.origin);
  if (!rp || rp.origin !== pending.origin || rp.rpId !== pending.rp_id) {
    return { ok: false, status: 401, code: 'PASSKEY_ORIGIN_MISMATCH', error: 'Passkey registration origin mismatch.' };
  }

  const credentialId = String(input.credentialId || '').trim();
  if (!credentialId || credentialId.length > MAX_CREDENTIAL_ID_LEN || !/^[A-Za-z0-9_-]+$/.test(credentialId)) {
    return { ok: false, status: 400, code: 'PASSKEY_INVALID_CREDENTIAL_ID', error: 'Valid base64url credentialId is required.' };
  }

  const existing = await store.getPasskeyCredential(credentialId);
  if (existing && existing.owner_did !== input.principal.canonicalDid) {
    return { ok: false, status: 409, code: 'PASSKEY_CONFLICT', error: 'This Passkey credential is already registered to a different identity.' };
  }

  const clientDataBuf = decodeBase64Url(input.clientDataJSON);
  if (!clientDataBuf) {
    return { ok: false, status: 400, code: 'PASSKEY_INVALID_CLIENT_DATA', error: 'Valid base64url clientDataJSON is required.' };
  }
  let clientData: { type?: unknown; challenge?: unknown; origin?: unknown };
  try {
    clientData = JSON.parse(clientDataBuf.toString('utf-8')) as { type?: unknown; challenge?: unknown; origin?: unknown };
  } catch {
    return { ok: false, status: 400, code: 'PASSKEY_INVALID_CLIENT_DATA', error: 'clientDataJSON is not valid JSON.' };
  }
  if (
    clientData.type !== 'webauthn.create' ||
    typeof clientData.challenge !== 'string' ||
    !safeEqualUtf8(clientData.challenge, pending.challenge) ||
    clientData.origin !== pending.origin
  ) {
    return { ok: false, status: 401, code: 'PASSKEY_CLIENT_DATA_MISMATCH', error: 'WebAuthn registration clientDataJSON verification failed.' };
  }

  const spkiBuf = decodeBase64Url(input.publicKeySpki);
  if (!spkiBuf) {
    return { ok: false, status: 400, code: 'PASSKEY_INVALID_PUBLIC_KEY', error: 'Valid base64url SPKI public key (getPublicKey()) is required.' };
  }
  const parsedKey = validateAndParseSpkiKey(spkiBuf);
  if (!parsedKey) {
    return { ok: false, status: 400, code: 'PASSKEY_UNSUPPORTED_KEY', error: 'Unsupported Passkey public key algorithm (use ES256 P-256, RS256 >= 2048-bit, or Ed25519).' };
  }

  let initialSignCount = 0;
  if (input.authenticatorData) {
    const authBuf = decodeBase64Url(input.authenticatorData);
    if (!authBuf) {
      return { ok: false, status: 400, code: 'PASSKEY_INVALID_AUTH_DATA', error: 'Invalid base64url authenticatorData.' };
    }
    const authCheck = parseAndCheckAuthenticatorData(authBuf, pending.rp_id);
    if (!authCheck.ok) {
      return { ok: false, status: 401, code: 'PASSKEY_AUTH_DATA_INVALID', error: authCheck.error };
    }
    initialSignCount = authCheck.signCount;
  }

  const now = new Date().toISOString();
  const label = typeof input.label === 'string' && input.label.trim() ? input.label.trim().slice(0, 80) : 'Agent OS Device Passkey';
  const record: PasskeyCredentialRecord = {
    credential_id: credentialId,
    owner_did: input.principal.canonicalDid,
    network: input.principal.network,
    account: input.principal.address,
    public_key_spki: spkiBuf.toString('base64url'),
    alg: parsedKey.alg,
    rp_id: pending.rp_id,
    sign_count: initialSignCount,
    label,
    created_at: now,
    last_used_at: now,
  };
  await store.putPasskeyCredential(record);
  const { public_key_spki: _omitted, ...safeView } = record;
  return { ok: true, credential: safeView };
}

export async function createPasskeyLoginChallenge(
  store: LobbyStore,
  input: {
    origin: string;
    account?: string;
    credentialId?: string;
    network?: unknown;
    lobbyId?: string;
  },
): Promise<
  | {
      ok: true;
      challengeId: string;
      challenge: string;
      rpId: string;
      allowCredentials: Array<{ id: string; type: 'public-key' }>;
      expiresAt: number;
    }
  | { ok: false; status: number; code: string; error: string }
> {
  const rp = resolveWebAuthnRpContext(input.origin);
  if (!rp) {
    return { ok: false, status: 400, code: 'PASSKEY_INVALID_ORIGIN', error: 'Invalid or non-HTTPS origin for Passkey sign-in.' };
  }

  const matches: PasskeyCredentialRecord[] = [];
  const requestedCredId = typeof input.credentialId === 'string' ? input.credentialId.trim() : '';
  if (requestedCredId) {
    const byId = await store.getPasskeyCredential(requestedCredId);
    if (byId && byId.rp_id === rp.rpId) matches.push(byId);
  }
  const requestedAccount = typeof input.account === 'string' ? input.account.trim() : '';
  if (requestedAccount) {
    const net = input.network === 'testnet' ? 'testnet' : 'mainnet';
    const parsed = parseConcordiumAddressOrDid(requestedAccount, net);
    if (parsed) {
      const byOwner = await store.listPasskeyCredentialsByOwner(parsed.canonicalDid);
      for (const c of byOwner) {
        if (c.rp_id === rp.rpId && !matches.some((m) => m.credential_id === c.credential_id)) {
          matches.push(c);
        }
      }
    }
  }

  // If the caller specified a credential or account and none are registered on the server,
  // tell the UI explicitly so it can smoothly guide a 1-time upgrade/registration via Concordium Wallet.
  if ((requestedCredId || requestedAccount) && matches.length === 0) {
    return {
      ok: false,
      status: 404,
      code: 'PASSKEY_NOT_REGISTERED',
      error: 'No server-registered Passkey found for this wallet yet. Sign in once with Concordium Wallet to bind your Passkey.',
    };
  }

  const challenge = randomBytes(32).toString('base64url');
  const expiresAt = Date.now() + PASSKEY_CHALLENGE_TTL_MS;
  const lobbyId = typeof input.lobbyId === 'string' && input.lobbyId.trim() ? input.lobbyId.trim().slice(0, 128) : undefined;
  const record: PasskeyChallenge = {
    id: `pkc_${randomUUID()}`,
    kind: 'login',
    challenge,
    origin: rp.origin,
    rp_id: rp.rpId,
    lobby_id: lobbyId,
    expected_credential_ids: matches.length > 0 ? matches.map((m) => m.credential_id) : undefined,
    expires_at: expiresAt,
  };
  await store.savePasskeyChallenge(record);
  return {
    ok: true,
    challengeId: record.id,
    challenge,
    rpId: rp.rpId,
    allowCredentials: matches.map((c) => ({ id: c.credential_id, type: 'public-key' as const })),
    expiresAt,
  };
}

export async function verifyPasskeyLoginAssertion(
  store: LobbyStore,
  input: {
    origin: string;
    challengeId: string;
    credentialId: string;
    clientDataJSON: string;
    authenticatorData: string;
    signature: string;
    lobbyId?: string;
  },
): Promise<
  | {
      ok: true;
      token: string;
      lobbyToken?: string;
      lobbyId?: string;
      identityRef: string;
      canonicalDid: string;
      network: 'mainnet' | 'testnet';
      address: string;
      isPlatformAdmin: boolean;
      credentialId: string;
    }
  | { ok: false; status: number; code: string; error: string }
> {
  const pending = await store.consumePasskeyChallenge(String(input.challengeId || '').trim());
  if (!pending || pending.kind !== 'login') {
    return { ok: false, status: 401, code: 'PASSKEY_AUTH_INVALID', error: 'Passkey login challenge is missing or expired.' };
  }
  if (Date.now() > pending.expires_at) {
    return { ok: false, status: 401, code: 'PASSKEY_AUTH_INVALID', error: 'Passkey login challenge expired.' };
  }
  const rp = resolveWebAuthnRpContext(input.origin);
  if (!rp || rp.origin !== pending.origin || rp.rpId !== pending.rp_id) {
    return { ok: false, status: 401, code: 'PASSKEY_AUTH_INVALID', error: 'Passkey login origin mismatch.' };
  }

  const credentialId = String(input.credentialId || '').trim();
  if (!credentialId) {
    return { ok: false, status: 401, code: 'PASSKEY_AUTH_INVALID', error: 'Missing credentialId.' };
  }
  if (pending.expected_credential_ids && !pending.expected_credential_ids.includes(credentialId)) {
    return { ok: false, status: 401, code: 'PASSKEY_AUTH_INVALID', error: 'Passkey credential does not match challenge.' };
  }

  const cred = await store.getPasskeyCredential(credentialId);
  if (!cred || cred.rp_id !== pending.rp_id) {
    return { ok: false, status: 401, code: 'PASSKEY_AUTH_INVALID', error: 'Passkey credential is not registered.' };
  }

  const clientDataBuf = decodeBase64Url(input.clientDataJSON);
  const authDataBuf = decodeBase64Url(input.authenticatorData);
  const sigBuf = decodeBase64Url(input.signature);
  if (!clientDataBuf || !authDataBuf || !sigBuf) {
    return { ok: false, status: 401, code: 'PASSKEY_AUTH_INVALID', error: 'Malformed WebAuthn assertion payload.' };
  }

  let clientData: { type?: unknown; challenge?: unknown; origin?: unknown };
  try {
    clientData = JSON.parse(clientDataBuf.toString('utf-8')) as { type?: unknown; challenge?: unknown; origin?: unknown };
  } catch {
    return { ok: false, status: 401, code: 'PASSKEY_AUTH_INVALID', error: 'Malformed clientDataJSON.' };
  }
  if (
    clientData.type !== 'webauthn.get' ||
    typeof clientData.challenge !== 'string' ||
    !safeEqualUtf8(clientData.challenge, pending.challenge) ||
    clientData.origin !== pending.origin
  ) {
    return { ok: false, status: 401, code: 'PASSKEY_AUTH_INVALID', error: 'WebAuthn clientDataJSON verification failed.' };
  }

  const authCheck = parseAndCheckAuthenticatorData(authDataBuf, cred.rp_id);
  if (!authCheck.ok) {
    return { ok: false, status: 401, code: 'PASSKEY_AUTH_INVALID', error: authCheck.error };
  }

  // Enforce monotonic signCount when non-zero (WebAuthn cloned-authenticator check)
  if ((cred.sign_count > 0 || authCheck.signCount > 0) && authCheck.signCount <= cred.sign_count) {
    return { ok: false, status: 401, code: 'PASSKEY_SIGN_COUNT_REGRESSION', error: 'Passkey signCount did not advance (possible cloned authenticator).' };
  }

  const spkiBuf = decodeBase64Url(cred.public_key_spki);
  const parsedKey = spkiBuf ? validateAndParseSpkiKey(spkiBuf) : null;
  if (!parsedKey) {
    return { ok: false, status: 401, code: 'PASSKEY_AUTH_INVALID', error: 'Stored Passkey public key could not be loaded.' };
  }

  const clientDataHash = createHash('sha256').update(clientDataBuf).digest();
  const signedData = Buffer.concat([authDataBuf, clientDataHash]);
  const verifyAlg = parsedKey.keyObj.asymmetricKeyType === 'ed25519' ? null : 'sha256';
  let sigOk = false;
  try {
    sigOk = verify(verifyAlg, signedData, parsedKey.keyObj, sigBuf);
  } catch {
    sigOk = false;
  }
  if (!sigOk) {
    return { ok: false, status: 401, code: 'PASSKEY_AUTH_INVALID', error: 'Passkey cryptographic signature verification failed.' };
  }

  await store.putPasskeyCredential({
    ...cred,
    sign_count: authCheck.signCount,
    last_used_at: new Date().toISOString(),
  });

  const token = issueSessionToken(cred.owner_did, 'seller-studio');
  const requestedLobbyId = pending.lobby_id || (typeof input.lobbyId === 'string' && input.lobbyId.trim() ? input.lobbyId.trim() : undefined);
  const lobbyToken = requestedLobbyId && requestedLobbyId !== 'seller-studio'
    ? issueSessionToken(cred.owner_did, requestedLobbyId)
    : undefined;

  return {
    ok: true,
    token,
    ...(lobbyToken ? { lobbyToken, lobbyId: requestedLobbyId } : {}),
    identityRef: cred.owner_did,
    canonicalDid: cred.owner_did,
    network: cred.network,
    address: cred.account,
    isPlatformAdmin: isPlatformAdminDid(cred.owner_did),
    credentialId: cred.credential_id,
  };
}
