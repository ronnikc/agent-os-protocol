// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital
//
// Zero-dependency Node 22 Concordium Identity Evidence Bridge.
// Supports EUDI PID (RFC 9901 SD-JWT VC + KB-JWT), Google/Apple Wallet mDL, and Persona KYC
// (HMAC-SHA256 Persona-Signature) emitting both Stage 1 CIS-4 Web3 ID + Concordium ZKP drafts
// and Stage 2 single-use Ed25519 handoff JWTs (`ccd-ext-id-handoff+jwt`) for Concordium IdPs.

import crypto from 'node:crypto';

export const IDENTITY_HANDOFF_JWT_TYP = 'ccd-ext-id-handoff+jwt';
export const IDENTITY_BRIDGE_VERSION = '1.1.0';

export const SUPPORTED_IDENTITY_PROFILES = Object.freeze({
  'eudi-pid-sd-jwt': {
    id: 'eudi-pid-sd-jwt',
    format: 'vc+sd-jwt',
    eligibleForNativeIssuance: true,
    eligibleForCis4Web3Id: true,
    assurance: 'high',
    requiredClaims: ['given_name', 'family_name', 'birthdate', 'nationality'],
    description: 'EUDI Wallet PID SD-JWT VC (RFC 9901 + KB-JWT holder binding)',
  },
  'google-mdl-openid4vp': {
    id: 'google-mdl-openid4vp',
    format: 'mso_mdoc',
    eligibleForNativeIssuance: true,
    eligibleForCis4Web3Id: true,
    assurance: 'high',
    requiredClaims: ['given_name', 'family_name', 'birth_date', 'issuing_country'],
    description: 'Google Wallet mDL (ISO 18013-5 OpenID4VP)',
  },
  'apple-mdl-openid4vp': {
    id: 'apple-mdl-openid4vp',
    format: 'mso_mdoc',
    eligibleForNativeIssuance: true,
    eligibleForCis4Web3Id: true,
    assurance: 'high',
    requiredClaims: ['given_name', 'family_name', 'birth_date', 'issuing_country'],
    description: 'Apple Wallet mDL (ISO 18013-5 OpenID4VP)',
  },
  'persona-kyc': {
    id: 'persona-kyc',
    format: 'persona-inquiry-v1',
    eligibleForNativeIssuance: true,
    eligibleForCis4Web3Id: true,
    assurance: 'high',
    requiredClaims: ['given_name', 'family_name', 'birthdate', 'country_of_residence'],
    description: 'Persona KYC Inquiry (HMAC-SHA256 Persona-Signature webhook or verified Inquiry API)',
  },
  'eudi-age-only': {
    id: 'eudi-age-only',
    format: 'vc+sd-jwt',
    eligibleForNativeIssuance: false,
    eligibleForCis4Web3Id: true,
    assurance: 'substantial',
    requiredClaims: ['age_over_18'],
    description: 'Eligibility-only age proof (allowed for CIS-4/ZKP eligibility; strictly rejected for native Base ID)',
  },
});

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input, 'utf8');
  return buf.toString('base64url');
}

function base64UrlDecode(str) {
  return Buffer.from(str, 'base64url').toString('utf8');
}

function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalJson(item)).join(',') + ']';
  }
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

function normalizeIsoDateToYyyymmdd(raw) {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (/^\d{8}$/.test(trimmed)) return trimmed;
  const m = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return undefined;
  return `${m[1]}${m[2]}${m[3]}`;
}

function normalizeCountryCode(raw) {
  if (typeof raw !== 'string') return undefined;
  const code = raw.trim().toUpperCase();
  return /^[A-Z]{2}$/.test(code) ? code : undefined;
}

export function computePreIdentityBindingDigest({
  genesisHash,
  idObjectRequestHash,
  intendedSignerPublicKey,
  profile,
  relyingPartyOrigin,
}) {
  return sha256Hex(
    canonicalJson({
      genesisHash,
      idObjectRequestHash,
      intendedSignerPublicKey,
      profile,
      relyingPartyOrigin,
      version: IDENTITY_BRIDGE_VERSION,
    }),
  );
}

export function signPersonaWebhookPayload(rawPayload, webhookSecret, timestampSec = Math.floor(Date.now() / 1000)) {
  const digest = crypto
    .createHmac('sha256', webhookSecret)
    .update(`${timestampSec}.${rawPayload}`, 'utf8')
    .digest('hex');
  return `t=${timestampSec},v1=${digest}`;
}

export function verifyPersonaInquiryEvidence({
  rawPayload,
  personaSignatureHeader,
  webhookSecret,
  maxSkewSeconds = 300,
  expectedReferenceId,
  nowSec = Math.floor(Date.now() / 1000),
}) {
  if (typeof rawPayload !== 'string' || !rawPayload.trim()) {
    return { ok: false, code: 'MALFORMED_PERSONA_PAYLOAD', message: 'Persona payload must be non-empty JSON.' };
  }
  if (!webhookSecret || !String(webhookSecret).trim()) {
    return {
      ok: false,
      code: 'PERSONA_WEBHOOK_SECRET_NOT_CONFIGURED',
      message: 'PERSONA_WEBHOOK_SECRET must be configured to verify Persona inquiry evidence fail-closed.',
    };
  }
  const header = String(personaSignatureHeader ?? '').trim();
  if (!header) {
    return { ok: false, code: 'MISSING_PERSONA_SIGNATURE', message: 'Persona-Signature header is required.' };
  }

  const parts = new Map();
  for (const seg of header.split(',')) {
    const idx = seg.indexOf('=');
    if (idx <= 0) continue;
    const k = seg.slice(0, idx).trim();
    const v = seg.slice(idx + 1).trim();
    if (!parts.has(k)) parts.set(k, []);
    parts.get(k).push(v);
  }
  const tStr = parts.get('t')?.[0];
  const v1Sigs = parts.get('v1') ?? [];
  const tSec = tStr ? Number(tStr) : NaN;
  if (!Number.isInteger(tSec) || v1Sigs.length === 0) {
    return { ok: false, code: 'MALFORMED_PERSONA_SIGNATURE', message: 'Persona-Signature must contain t= and v1=.' };
  }
  if (Math.abs(nowSec - tSec) > maxSkewSeconds) {
    return { ok: false, code: 'PERSONA_SIGNATURE_EXPIRED', message: 'Persona-Signature timestamp outside replay window.' };
  }

  const expectedMac = crypto.createHmac('sha256', webhookSecret).update(`${tSec}.${rawPayload}`, 'utf8').digest();
  let matched = false;
  for (const candHex of v1Sigs) {
    if (!/^[0-9a-fA-F]{64}$/.test(candHex)) continue;
    const candBuf = Buffer.from(candHex, 'hex');
    if (candBuf.length === expectedMac.length && crypto.timingSafeEqual(candBuf, expectedMac)) {
      matched = true;
      break;
    }
  }
  if (!matched) {
    return { ok: false, code: 'INVALID_PERSONA_SIGNATURE', message: 'Persona HMAC-SHA256 signature verification failed.' };
  }

  let parsed;
  try {
    parsed = JSON.parse(rawPayload);
  } catch {
    return { ok: false, code: 'MALFORMED_PERSONA_PAYLOAD', message: 'Invalid JSON in Persona payload.' };
  }

  const rootData = parsed?.data ?? parsed ?? {};
  const inquiry = rootData?.attributes?.payload?.data ?? rootData;
  const inquiryId = String(inquiry?.id ?? '').trim();
  const inqAttrs = inquiry?.attributes ?? {};
  const status = String(inqAttrs.status ?? '').trim().toLowerCase();

  if (!inquiryId) {
    return { ok: false, code: 'MISSING_PERSONA_INQUIRY_ID', message: 'Persona inquiry.id is required.' };
  }
  if (status !== 'approved' && status !== 'completed') {
    return {
      ok: false,
      code: 'PERSONA_INQUIRY_NOT_APPROVED',
      message: `Persona inquiry status "${status || 'unknown'}" is not approved/completed.`,
    };
  }
  const refId = String(inqAttrs['reference-id'] ?? inqAttrs.referenceId ?? '').trim();
  if (expectedReferenceId && refId !== expectedReferenceId) {
    return { ok: false, code: 'PERSONA_REFERENCE_MISMATCH', message: 'Persona inquiry reference-id mismatch.' };
  }

  const fields = inqAttrs.fields ?? {};
  const fieldVal = (key) => {
    const entry = fields[key];
    return entry && typeof entry === 'object' && 'value' in entry ? entry.value : inqAttrs[key];
  };

  const givenName = String(fieldVal('name-first') ?? fieldVal('given_name') ?? '').trim();
  const familyName = String(fieldVal('name-last') ?? fieldVal('family_name') ?? '').trim();
  const dob = normalizeIsoDateToYyyymmdd(fieldVal('birthdate'));
  const country = normalizeCountryCode(
    fieldVal('address-country-code') ?? fieldVal('country-code') ?? fieldVal('country_of_residence'),
  );
  const nationality = normalizeCountryCode(fieldVal('nationality') ?? country);
  const idClass = String(fieldVal('id-class') ?? fieldVal('identification-class') ?? 'pp').toLowerCase();

  if (!givenName || !familyName || !dob || !country) {
    return {
      ok: false,
      code: 'MISSING_REQUIRED_CLAIM',
      message: 'Persona inquiry missing required claims (name-first, name-last, birthdate, address-country-code).',
    };
  }

  return {
    ok: true,
    providerReferenceId: inquiryId,
    claims: {
      given_name: givenName,
      family_name: familyName,
      birthdate: `${dob.slice(0, 4)}-${dob.slice(4, 6)}-${dob.slice(6, 8)}`,
      country_of_residence: country,
      nationality: nationality ?? country,
      persona_inquiry_id: inquiryId,
      persona_status: status,
    },
    attributes: {
      firstName: givenName,
      lastName: familyName,
      dob,
      countryOfResidence: country,
      nationality: nationality ?? country,
      idDocType: idClass.includes('dl') ? '3' : idClass.includes('id') ? '2' : '1',
      idDocIssuer: nationality ?? country,
      evidenceProvider: 'persona-kyc',
      assuranceLevel: 'high',
      evidenceRefHash: sha256Hex(`persona-inquiry:${inquiryId}`),
    },
  };
}

export function verifySdJwtPresentation({
  sdJwt,
  trustedIssuerPublicKeyPem,
  expectedNonce,
  expectedAudience,
  nowSec = Math.floor(Date.now() / 1000),
}) {
  if (typeof sdJwt !== 'string' || !sdJwt.includes('~')) {
    return { ok: false, code: 'MALFORMED_SD_JWT', message: 'Expected compact SD-JWT VC (~ delimited).' };
  }
  const parts = sdJwt.split('~');
  const issuerJwt = parts[0];
  const maybeKbJwt = parts[parts.length - 1];
  const disclosureStrings = parts.slice(1, -1).filter(Boolean);

  const jwtSegments = issuerJwt.split('.');
  if (jwtSegments.length !== 3) {
    return { ok: false, code: 'MALFORMED_ISSUER_JWT', message: 'Issuer JWT must have 3 segments.' };
  }
  const [hdrB64, payB64, sigB64] = jwtSegments;
  let header;
  let payload;
  try {
    header = JSON.parse(base64UrlDecode(hdrB64));
    payload = JSON.parse(base64UrlDecode(payB64));
  } catch {
    return { ok: false, code: 'MALFORMED_ISSUER_JWT', message: 'Invalid JSON in issuer JWT.' };
  }
  if (header.alg !== 'EdDSA') {
    return { ok: false, code: 'UNSUPPORTED_ALG', message: `Expected EdDSA, got ${header.alg}` };
  }
  const sigValid = crypto.verify(
    null,
    Buffer.from(`${hdrB64}.${payB64}`, 'utf8'),
    crypto.createPublicKey(trustedIssuerPublicKeyPem),
    Buffer.from(sigB64, 'base64url'),
  );
  if (!sigValid) {
    return { ok: false, code: 'INVALID_ISSUER_SIGNATURE', message: 'Issuer JWT signature failed.' };
  }
  if (typeof payload.exp === 'number' && payload.exp <= nowSec) {
    return { ok: false, code: 'CREDENTIAL_EXPIRED', message: 'Issuer credential is expired.' };
  }

  const sdDigests = new Set(Array.isArray(payload._sd) ? payload._sd : []);
  const claims = { ...payload };
  delete claims._sd;

  for (const disc of disclosureStrings) {
    const digest = crypto.createHash('sha256').update(disc, 'ascii').digest('base64url');
    if (!sdDigests.has(digest)) {
      return { ok: false, code: 'UNCOMMITTED_DISCLOSURE', message: 'Disclosure digest not committed in _sd.' };
    }
    let decoded;
    try {
      decoded = JSON.parse(base64UrlDecode(disc));
    } catch {
      return { ok: false, code: 'MALFORMED_DISCLOSURE', message: 'Disclosure is not valid JSON.' };
    }
    if (!Array.isArray(decoded) || decoded.length !== 3) {
      return { ok: false, code: 'MALFORMED_DISCLOSURE', message: 'Disclosure must be [salt, name, value].' };
    }
    claims[decoded[1]] = decoded[2];
  }

  if (!maybeKbJwt) {
    return { ok: false, code: 'MISSING_KB_JWT', message: 'Holder KB-JWT binding is required.' };
  }
  const kbParts = maybeKbJwt.split('.');
  if (kbParts.length !== 3) {
    return { ok: false, code: 'MALFORMED_KB_JWT', message: 'KB-JWT must have 3 segments.' };
  }
  const [kbHdrB64, kbPayB64, kbSigB64] = kbParts;
  const kbHdr = JSON.parse(base64UrlDecode(kbHdrB64));
  const kbPay = JSON.parse(base64UrlDecode(kbPayB64));
  if (kbHdr.typ !== 'kb+jwt' || kbHdr.alg !== 'EdDSA') {
    return { ok: false, code: 'INVALID_KB_JWT_HEADER', message: 'KB-JWT must use typ=kb+jwt, alg=EdDSA.' };
  }
  if (kbPay.nonce !== expectedNonce) {
    return { ok: false, code: 'NONCE_MISMATCH', message: 'KB-JWT nonce does not match challenge.' };
  }
  if (kbPay.aud !== expectedAudience) {
    return { ok: false, code: 'AUDIENCE_MISMATCH', message: 'KB-JWT audience mismatch.' };
  }
  const expectedSdHash = crypto
    .createHash('sha256')
    .update(`${parts.slice(0, -1).join('~')}~`, 'ascii')
    .digest('base64url');
  if (kbPay.sd_hash !== expectedSdHash) {
    return { ok: false, code: 'SD_HASH_MISMATCH', message: 'KB-JWT sd_hash mismatch.' };
  }
  const cnfJwk = payload?.cnf?.jwk;
  if (!cnfJwk) {
    return { ok: false, code: 'MISSING_CNF_JWK', message: 'SD-JWT missing cnf.jwk.' };
  }
  const kbValid = crypto.verify(
    null,
    Buffer.from(`${kbHdrB64}.${kbPayB64}`, 'utf8'),
    crypto.createPublicKey({ key: cnfJwk, format: 'jwk' }),
    Buffer.from(kbSigB64, 'base64url'),
  );
  if (!kbValid) {
    return { ok: false, code: 'INVALID_KB_JWT_SIGNATURE', message: 'KB-JWT holder signature failed.' };
  }

  return { ok: true, claims, issuer: String(payload.iss ?? ''), holderBindingVerified: true };
}

export function issueSyntheticSdJwtPresentation({
  issuerPrivateKeyPem,
  issuerId = 'https://test-pid-issuer.local',
  claims,
  nonce,
  audience,
  vct = 'urn:eu.europa.ec.eudi:pid:1',
  expOffsetSec = 600,
}) {
  const holderKeys = crypto.generateKeyPairSync('ed25519');
  const holderJwk = holderKeys.publicKey.export({ format: 'jwk' });
  const nowSec = Math.floor(Date.now() / 1000);
  const disclosures = [];
  const sdDigests = [];

  for (const [k, v] of Object.entries(claims)) {
    const salt = base64UrlEncode(crypto.randomBytes(16));
    const disc = base64UrlEncode(JSON.stringify([salt, k, v]));
    disclosures.push(disc);
    sdDigests.push(crypto.createHash('sha256').update(disc, 'ascii').digest('base64url'));
  }

  const hdr = base64UrlEncode(JSON.stringify({ alg: 'EdDSA', typ: 'vc+sd-jwt' }));
  const pay = base64UrlEncode(
    JSON.stringify({
      iss: issuerId,
      vct,
      iat: nowSec,
      exp: nowSec + expOffsetSec,
      _sd_alg: 'sha-256',
      _sd: sdDigests,
      cnf: { jwk: holderJwk },
    }),
  );
  const sig = crypto
    .sign(null, Buffer.from(`${hdr}.${pay}`, 'utf8'), crypto.createPrivateKey(issuerPrivateKeyPem))
    .toString('base64url');

  const sdJwtPrefix = `${hdr}.${pay}.${sig}~${disclosures.join('~')}~`;
  const sdHash = crypto.createHash('sha256').update(sdJwtPrefix, 'ascii').digest('base64url');
  const kbHdr = base64UrlEncode(JSON.stringify({ alg: 'EdDSA', typ: 'kb+jwt' }));
  const kbPay = base64UrlEncode(JSON.stringify({ iat: nowSec, aud: audience, nonce, sd_hash: sdHash }));
  const kbSig = crypto
    .sign(null, Buffer.from(`${kbHdr}.${kbPay}`, 'utf8'), holderKeys.privateKey)
    .toString('base64url');
  return `${sdJwtPrefix}${kbHdr}.${kbPay}.${kbSig}`;
}

export function buildConcordiumAgeAndCountryZkpStatements({
  minAge,
  allowedCountries,
  excludedCountries,
  attributeForJurisdiction = 'countryOfResidence',
  referenceDate = new Date(),
} = {}) {
  const statements = [];
  if (typeof minAge === 'number' && Number.isInteger(minAge) && minAge > 0) {
    const cutoffYear = referenceDate.getUTCFullYear() - minAge;
    const mm = String(referenceDate.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(referenceDate.getUTCDate()).padStart(2, '0');
    statements.push({
      type: 'AttributeInRange',
      attributeTag: 'dob',
      lower: '19000101',
      upper: `${cutoffYear}${mm}${dd}`,
    });
  }
  if (Array.isArray(allowedCountries) && allowedCountries.length > 0) {
    statements.push({
      type: 'AttributeInSet',
      attributeTag: attributeForJurisdiction,
      set: [...new Set(allowedCountries.map((c) => String(c).trim().toUpperCase()).filter(Boolean))].sort(),
    });
  }
  if (Array.isArray(excludedCountries) && excludedCountries.length > 0) {
    statements.push({
      type: 'AttributeNotInSet',
      attributeTag: attributeForJurisdiction,
      set: [...new Set(excludedCountries.map((c) => String(c).trim().toUpperCase()).filter(Boolean))].sort(),
    });
  }
  return statements;
}

export function buildCis4Web3IdCredentialDraft(attributes, { profile, subjectAccountAddress, issuerContract, validityDays = 365, now = new Date() }) {
  const validUntilDate = new Date(now.getTime() + validityDays * 86_400_000);
  const cis4Attrs = {
    ...(attributes.dob ? { dob: attributes.dob } : {}),
    ...(attributes.countryOfResidence ? { countryOfResidence: attributes.countryOfResidence } : {}),
    ...(attributes.nationality ? { nationality: attributes.nationality } : {}),
    ...(attributes.idDocType ? { idDocType: attributes.idDocType } : {}),
    ...(typeof attributes.ageOver18 === 'boolean' ? { ageOver18: attributes.ageOver18 } : {}),
    evidenceProvider: attributes.evidenceProvider,
    assuranceLevel: attributes.assuranceLevel,
    evidenceRefHash: attributes.evidenceRefHash,
  };
  const body = {
    schema: 'concordium-cis4-web3id-draft/v1',
    profile,
    evidenceProvider: attributes.evidenceProvider,
    assuranceLevel: attributes.assuranceLevel,
    ...(subjectAccountAddress ? { subjectAccountAddress: String(subjectAccountAddress).trim() } : {}),
    ...(issuerContract ? { issuerContract } : {}),
    validFrom: now.toISOString(),
    validUntil: validUntilDate.toISOString(),
    attributes: cis4Attrs,
  };
  return {
    ...body,
    credentialDigest: sha256Hex(canonicalJson(body)),
    note: 'Permissionless CIS-4 Web3 ID credential draft supporting Concordium ZKPs (age/country); Base L1 account creation & L1 AR shares require a Native Concordium IdP.',
  };
}

export class IdentityEvidenceBridge {
  constructor({
    expectedGenesisHash,
    issuerId = 'https://identity-bridge.agent-os-protocol.com',
    idpAudience = 'http://identity-provider-service:7011',
    challengeTtlSec = 180,
    handoffTtlSec = 120,
    trustedSdJwtIssuers = {},
    personaWebhookSecret,
    allowSyntheticMdlFixtures = true,
    now = () => Math.floor(Date.now() / 1000),
  }) {
    this.expectedGenesisHash = expectedGenesisHash;
    this.issuerId = issuerId;
    this.idpAudience = idpAudience;
    this.challengeTtlSec = challengeTtlSec;
    this.handoffTtlSec = handoffTtlSec;
    this.trustedSdJwtIssuers = { ...trustedSdJwtIssuers };
    this.personaWebhookSecret = personaWebhookSecret;
    this.allowSyntheticMdlFixtures = allowSyntheticMdlFixtures;
    this.now = now;

    const kp = crypto.generateKeyPairSync('ed25519');
    this.handoffPrivateKey = kp.privateKey;
    this.handoffPublicKey = kp.publicKey;
    this.handoffKid = `agent-os-id-bridge-${crypto.randomBytes(6).toString('hex')}`;

    this.profiles = new Map(Object.entries(SUPPORTED_IDENTITY_PROFILES));
    this.customAdapters = new Map();
    this.challenges = new Map();
    this.consumedJtis = new Map();
  }

  registerAdapter(profile, adapter) {
    this.profiles.set(profile.id, profile);
    this.customAdapters.set(profile.id, adapter);
  }

  listProfiles() {
    return [...this.profiles.values()];
  }

  getJwks() {
    const jwk = this.handoffPublicKey.export({ format: 'jwk' });
    return { keys: [{ ...jwk, kid: this.handoffKid, use: 'sig', alg: 'EdDSA' }] };
  }

  createChallenge({ profile = 'eudi-pid-sd-jwt', genesisHash = this.expectedGenesisHash, idObjectRequestHash, intendedSignerPublicKey, relyingPartyOrigin }) {
    const profileDef = this.profiles.get(profile);
    if (!profileDef) {
      return { ok: false, code: 'UNSUPPORTED_PROFILE', message: `Unsupported profile: ${profile}` };
    }
    if (genesisHash !== this.expectedGenesisHash) {
      return { ok: false, code: 'NETWORK_MISMATCH', message: 'Challenge genesisHash does not match bridge network.' };
    }
    if (!idObjectRequestHash || !intendedSignerPublicKey || !relyingPartyOrigin) {
      return {
        ok: false,
        code: 'INVALID_CHALLENGE_REQUEST',
        message: 'idObjectRequestHash, intendedSignerPublicKey, and relyingPartyOrigin are required.',
      };
    }

    const challengeId = crypto.randomUUID();
    const nonce = base64UrlEncode(crypto.randomBytes(24));
    const nowSec = this.now();
    const preIdentityRequestDigest = computePreIdentityBindingDigest({
      genesisHash,
      idObjectRequestHash,
      intendedSignerPublicKey,
      profile,
      relyingPartyOrigin,
    });
    const record = {
      challengeId,
      nonce,
      profile,
      genesisHash,
      idObjectRequestHash,
      intendedSignerPublicKey,
      relyingPartyOrigin,
      preIdentityRequestDigest,
      createdAt: nowSec,
      expiresAt: nowSec + this.challengeTtlSec,
      consumed: false,
    };
    this.challenges.set(challengeId, record);

    return {
      ok: true,
      challengeId,
      nonce,
      profile,
      audience: this.issuerId,
      preIdentityRequestDigest,
      expiresAt: record.expiresAt,
      eligibleForNativeIssuance: profileDef.eligibleForNativeIssuance,
      eligibleForCis4Web3Id: profileDef.eligibleForCis4Web3Id,
    };
  }

  _verifyEvidence(profileDef, input, ctx) {
    const custom = this.customAdapters.get(profileDef.id);
    if (custom) return custom.verify(input, ctx);

    if (profileDef.id === 'persona-kyc') {
      return verifyPersonaInquiryEvidence({
        rawPayload: input.personaPayload ?? input.rawPayload ?? '',
        personaSignatureHeader: input.personaSignature,
        webhookSecret: this.personaWebhookSecret,
        expectedReferenceId: input.expectedReferenceId,
        nowSec: ctx.nowSec,
      });
    }

    if (profileDef.format === 'vc+sd-jwt') {
      const issuerKey = input.trustedIssuerPublicKeyPem ?? this.trustedSdJwtIssuers[input.issuerId ?? 'https://test-pid-issuer.local'];
      if (!issuerKey) {
        return { ok: false, code: 'UNTRUSTED_ISSUER', message: 'No trusted issuer key configured for SD-JWT VC.' };
      }
      const res = verifySdJwtPresentation({
        sdJwt: input.sdJwt,
        trustedIssuerPublicKeyPem: issuerKey,
        expectedNonce: ctx.expectedNonce,
        expectedAudience: ctx.expectedAudience,
        nowSec: ctx.nowSec,
      });
      if (!res.ok) return res;
      for (const reqClaim of profileDef.requiredClaims) {
        if (res.claims[reqClaim] === undefined || res.claims[reqClaim] === null || res.claims[reqClaim] === '') {
          return { ok: false, code: 'MISSING_REQUIRED_CLAIM', message: `Missing required claim: ${reqClaim}` };
        }
      }
      return {
        ok: true,
        claims: res.claims,
        providerReferenceId: sha256Hex(String(input.sdJwt)).slice(0, 24),
        attributes: {
          firstName: typeof res.claims.given_name === 'string' ? res.claims.given_name : undefined,
          lastName: typeof res.claims.family_name === 'string' ? res.claims.family_name : undefined,
          dob: normalizeIsoDateToYyyymmdd(res.claims.birthdate ?? res.claims.birth_date),
          countryOfResidence: normalizeCountryCode(res.claims.country_of_residence ?? res.claims.issuing_country ?? res.claims.nationality),
          nationality: normalizeCountryCode(res.claims.nationality ?? res.claims.issuing_country),
          idDocType: '1',
          idDocIssuer: normalizeCountryCode(res.claims.issuing_country ?? res.claims.nationality),
          ageOver18: typeof res.claims.age_over_18 === 'boolean' ? res.claims.age_over_18 : undefined,
          evidenceProvider: profileDef.id,
          assuranceLevel: profileDef.assurance,
          evidenceRefHash: sha256Hex(`sd-jwt:${res.issuer}:${ctx.expectedNonce}`),
        },
      };
    }

    if (profileDef.format === 'mso_mdoc') {
      if (!this.allowSyntheticMdlFixtures) {
        return { ok: false, code: 'MDL_DEVICE_AUTH_VERIFIER_REQUIRED', message: 'Synthetic mDL fixtures are disabled.' };
      }
      const mdlClaims = input.mdlClaims ?? {};
      if (String(input.nonce ?? '') !== ctx.expectedNonce) {
        return { ok: false, code: 'NONCE_MISMATCH', message: 'mDL session nonce does not match challenge.' };
      }
      for (const reqClaim of profileDef.requiredClaims) {
        if (mdlClaims[reqClaim] === undefined || mdlClaims[reqClaim] === null || mdlClaims[reqClaim] === '') {
          return { ok: false, code: 'MISSING_REQUIRED_CLAIM', message: `Missing required mDL claim: ${reqClaim}` };
        }
      }
      return {
        ok: true,
        claims: mdlClaims,
        providerReferenceId: sha256Hex(canonicalJson(mdlClaims)).slice(0, 24),
        attributes: {
          firstName: String(mdlClaims.given_name),
          lastName: String(mdlClaims.family_name),
          dob: normalizeIsoDateToYyyymmdd(mdlClaims.birth_date ?? mdlClaims.birthdate),
          countryOfResidence: normalizeCountryCode(mdlClaims.country_of_residence ?? mdlClaims.issuing_country),
          nationality: normalizeCountryCode(mdlClaims.nationality ?? mdlClaims.issuing_country),
          idDocType: '3',
          idDocIssuer: normalizeCountryCode(mdlClaims.issuing_country),
          evidenceProvider: profileDef.id,
          assuranceLevel: profileDef.assurance,
          evidenceRefHash: sha256Hex(`mdl:${profileDef.id}:${ctx.expectedNonce}`),
        },
      };
    }

    return { ok: false, code: 'UNSUPPORTED_ADAPTER', message: `No adapter registered for profile: ${profileDef.id}` };
  }

  verifyForCis4Web3Id(input) {
    const profileDef = this.profiles.get(input.profile);
    if (!profileDef || !profileDef.eligibleForCis4Web3Id) {
      return { ok: false, code: 'UNSUPPORTED_CIS4_PROFILE', message: `Profile not eligible for CIS-4 Web3 ID: ${input.profile}` };
    }
    const nowSec = this.now();
    const verified = this._verifyEvidence(profileDef, input, {
      profile: profileDef,
      expectedNonce: input.expectedNonce ?? '',
      expectedAudience: this.issuerId,
      nowSec,
    });
    if (!verified.ok) return verified;

    const cis4CredentialDraft = buildCis4Web3IdCredentialDraft(verified.attributes, {
      profile: profileDef.id,
      subjectAccountAddress: input.subjectAccountAddress,
      issuerContract: input.issuerContract,
      now: new Date(nowSec * 1000),
    });
    return {
      ok: true,
      profile: profileDef.id,
      providerReferenceId: verified.providerReferenceId,
      attributes: verified.attributes,
      cis4CredentialDraft,
    };
  }

  verifyAndIssueHandoff(input) {
    const ch = this.challenges.get(input.challengeId);
    if (!ch) return { ok: false, code: 'UNKNOWN_CHALLENGE', message: 'Challenge ID not found.' };
    if (ch.consumed) return { ok: false, code: 'CHALLENGE_ALREADY_USED', message: 'Challenge has already been consumed.' };
    const nowSec = this.now();
    if (ch.expiresAt <= nowSec) return { ok: false, code: 'CHALLENGE_EXPIRED', message: 'Challenge has expired.' };

    const profileDef = this.profiles.get(ch.profile);
    if (!profileDef) return { ok: false, code: 'UNSUPPORTED_PROFILE', message: `Unsupported profile: ${ch.profile}` };
    if (!profileDef.eligibleForNativeIssuance) {
      return {
        ok: false,
        code: 'PROFILE_NOT_ELIGIBLE_FOR_NATIVE_ISSUANCE',
        message: `Profile "${ch.profile}" is eligibility-only and cannot mint a native Concordium Base ID.`,
      };
    }

    const verified = this._verifyEvidence(profileDef, input, {
      profile: profileDef,
      expectedNonce: ch.nonce,
      expectedAudience: this.issuerId,
      nowSec,
    });
    if (!verified.ok) return verified;

    ch.consumed = true;

    const jti = crypto.randomUUID();
    const payload = {
      iss: this.issuerId,
      aud: this.idpAudience,
      jti,
      iat: nowSec,
      exp: nowSec + this.handoffTtlSec,
      profile: ch.profile,
      assurance: profileDef.assurance,
      genesisHash: ch.genesisHash,
      intendedSignerPublicKey: ch.intendedSignerPublicKey,
      relyingPartyOrigin: ch.relyingPartyOrigin,
      preIdentityRequestDigest: ch.preIdentityRequestDigest,
      evidenceProvider: verified.attributes.evidenceProvider,
      evidenceRefHash: verified.attributes.evidenceRefHash,
      verifiedAttributeCount: profileDef.requiredClaims.length,
    };

    const hdr = base64UrlEncode(JSON.stringify({ alg: 'EdDSA', typ: IDENTITY_HANDOFF_JWT_TYP, kid: this.handoffKid }));
    const pay = base64UrlEncode(JSON.stringify(payload));
    const sig = crypto.sign(null, Buffer.from(`${hdr}.${pay}`, 'utf8'), this.handoffPrivateKey).toString('base64url');

    const cis4CredentialDraft = buildCis4Web3IdCredentialDraft(verified.attributes, {
      profile: ch.profile,
      subjectAccountAddress: input.subjectAccountAddress,
      now: new Date(nowSec * 1000),
    });

    return {
      ok: true,
      handoffJwt: `${hdr}.${pay}.${sig}`,
      payload,
      protectedIdpAttributes: verified.attributes,
      cis4CredentialDraft,
    };
  }

  consumeHandoffAssertion({
    handoffJwt,
    expectedGenesisHash = this.expectedGenesisHash,
    expectedIdObjectRequestHash,
    expectedIntendedSignerPublicKey,
    expectedRelyingPartyOrigin,
    expectedProfile,
  }) {
    if (typeof handoffJwt !== 'string' || handoffJwt.split('.').length !== 3) {
      return { ok: false, code: 'MALFORMED_HANDOFF_JWT', message: 'Invalid compact JWT format.' };
    }
    const [hdrB64, payB64, sigB64] = handoffJwt.split('.');
    let header;
    let payload;
    try {
      header = JSON.parse(base64UrlDecode(hdrB64));
      payload = JSON.parse(base64UrlDecode(payB64));
    } catch {
      return { ok: false, code: 'MALFORMED_HANDOFF_JWT', message: 'Invalid JSON in handoff JWT.' };
    }
    if (header.alg !== 'EdDSA' || header.typ !== IDENTITY_HANDOFF_JWT_TYP) {
      return { ok: false, code: 'INVALID_HANDOFF_HEADER', message: 'Unexpected JWT header alg/typ.' };
    }
    const sigValid = crypto.verify(
      null,
      Buffer.from(`${hdrB64}.${payB64}`, 'utf8'),
      this.handoffPublicKey,
      Buffer.from(sigB64, 'base64url'),
    );
    if (!sigValid) {
      return { ok: false, code: 'INVALID_HANDOFF_SIGNATURE', message: 'Handoff JWT signature failed.' };
    }

    const nowSec = this.now();
    if (payload.iss !== this.issuerId || payload.aud !== this.idpAudience) {
      return { ok: false, code: 'UNTRUSTED_HANDOFF_ISS_AUD', message: 'Issuer or audience mismatch.' };
    }
    if (typeof payload.exp !== 'number' || payload.exp <= nowSec) {
      return { ok: false, code: 'HANDOFF_EXPIRED', message: 'Handoff assertion has expired.' };
    }
    if (payload.genesisHash !== expectedGenesisHash) {
      return { ok: false, code: 'NETWORK_MISMATCH', message: 'Handoff genesis hash does not match node.' };
    }
    if (payload.intendedSignerPublicKey !== expectedIntendedSignerPublicKey) {
      return { ok: false, code: 'SIGNER_KEY_MISMATCH', message: 'Intended signer public key mismatch.' };
    }

    const recomputedDigest = computePreIdentityBindingDigest({
      genesisHash: expectedGenesisHash,
      idObjectRequestHash: expectedIdObjectRequestHash,
      intendedSignerPublicKey: expectedIntendedSignerPublicKey,
      profile: expectedProfile ?? payload.profile,
      relyingPartyOrigin: expectedRelyingPartyOrigin ?? payload.relyingPartyOrigin,
    });
    if (recomputedDigest !== payload.preIdentityRequestDigest) {
      return {
        ok: false,
        code: 'PRE_IDENTITY_REQUEST_MISMATCH',
        message: 'Pre-identity request digest does not match signed handoff.',
      };
    }

    const existing = this.consumedJtis.get(payload.jti);
    if (existing) {
      if (existing.bindingDigest === recomputedDigest) {
        return { ok: true, idempotentRetry: true, issuanceDecision: existing.decision };
      }
      return {
        ok: false,
        code: 'HANDOFF_REPLAY_CONFLICT',
        message: 'Handoff assertion jti was already consumed under a different request binding.',
      };
    }

    const decision = {
      decisionId: crypto.randomUUID(),
      jti: payload.jti,
      status: 'approved_for_idp_issuance',
      genesisHash: payload.genesisHash,
      intendedSignerPublicKey: payload.intendedSignerPublicKey,
      profile: payload.profile,
      evidenceProvider: payload.evidenceProvider,
      assurance: payload.assurance,
      consumedAt: nowSec,
    };
    this.consumedJtis.set(payload.jti, { bindingDigest: recomputedDigest, decision });
    return { ok: true, idempotentRetry: false, issuanceDecision: decision };
  }
}
