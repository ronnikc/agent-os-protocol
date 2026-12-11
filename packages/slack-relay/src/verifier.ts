// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { createHmac, createPublicKey, timingSafeEqual, verify as cryptoVerify } from 'node:crypto';

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/** Verify that a request's headers signature matches the raw body bytes and Slack signing secret. */
export function verifySlackSignature(
  signingSecret: string,
  rawBody: string,
  timestampHeader: string | undefined,
  signatureHeader: string | undefined
): boolean {
  if (!timestampHeader || !signatureHeader) return false;

  // Prevent replay attacks (reject payloads outside a 5-minute window)
  const nowSec = Math.floor(Date.now() / 1000);
  const timestamp = parseInt(timestampHeader, 10);
  if (isNaN(timestamp) || Math.abs(nowSec - timestamp) > 300) return false;

  const baseString = `v0:${timestamp}:${rawBody}`;
  const hmac = createHmac('sha256', signingSecret);
  hmac.update(baseString, 'utf8');
  
  const expectedSignature = `v0=${hmac.digest('hex')}`;

  try {
    const signatureBuffer = Buffer.from(signatureHeader, 'utf8');
    const expectedBuffer = Buffer.from(expectedSignature, 'utf8');
    if (signatureBuffer.length !== expectedBuffer.length) return false;
    
    // Constant-time comparison to mitigate timing attacks
    return timingSafeEqual(signatureBuffer, expectedBuffer);
  } catch {
    return false;
  }
}

/**
 * Verify a Discord Interactions Ed25519 request signature (`X-Signature-Ed25519` & `X-Signature-Timestamp`)
 * with a strict 5-minute timestamp replay window.
 */
export function verifyDiscordSignature(
  publicKeyHex: string,
  rawBody: string,
  timestampHeader: string | undefined,
  signatureHeader: string | undefined,
): boolean {
  if (!publicKeyHex || !timestampHeader || !signatureHeader) return false;
  const trimmedKey = publicKeyHex.trim();
  const trimmedSig = signatureHeader.trim();
  if (!/^[0-9a-f]{64}$/i.test(trimmedKey) || !/^[0-9a-f]{128}$/i.test(trimmedSig)) {
    return false;
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const timestamp = parseInt(timestampHeader, 10);
  if (isNaN(timestamp) || Math.abs(nowSec - timestamp) > 300) return false;

  try {
    const rawKey = Buffer.from(trimmedKey, 'hex');
    const spkiDer = Buffer.concat([ED25519_SPKI_PREFIX, rawKey]);
    const keyObj = createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });
    const sigBuf = Buffer.from(trimmedSig, 'hex');
    const message = Buffer.from(`${timestampHeader}${rawBody}`, 'utf8');
    return cryptoVerify(null, message, keyObj, sigBuf);
  } catch {
    return false;
  }
}
