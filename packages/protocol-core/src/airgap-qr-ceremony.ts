// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Air-Gapped Animated Multi-Frame QR Co-Signing Ceremony Codec (`AO-29C`).
 *
 * Splits signing challenges and signed DecisionReceipts into compact CRC32-checked
 * QR frames (`aosqr1:<idx>/<total>:<sha16>:<crc32>:<chunk>`) with whole-payload
 * SHA-256 verification so Desktop/Panel and offline Mobile Companion signers can
 * exchange approvals across a physical air gap with zero network traffic.
 */

import { createHash } from 'node:crypto';
import { canonicalDecisionJson } from './decision-receipts.js';

export const AIRGAP_QR_FRAME_PREFIX = 'aosqr1' as const;
export const QR_FRAME_CORRUPTED_CODE = 'QR_FRAME_CORRUPTED' as const;
export const QR_INCOMPLETE_FRAMES_CODE = 'QR_INCOMPLETE_FRAMES' as const;
export const QR_PAYLOAD_DIGEST_MISMATCH_CODE = 'QR_PAYLOAD_DIGEST_MISMATCH' as const;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32Hex(input: string): string {
  const buf = Buffer.from(input, 'utf8');
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0');
}

export interface EncodedAirGapQrBundle {
  payloadSha256: string;
  frameCount: number;
  frames: string[];
}

export function encodeAirGapQrFrames(
  payload: unknown,
  options: { maxChunkChars?: number } = {},
): EncodedAirGapQrBundle {
  const maxChunk = Math.max(48, Math.min(options.maxChunkChars ?? 180, 600));
  const canonical = canonicalDecisionJson(payload);
  const payloadSha256 = createHash('sha256').update(canonical, 'utf8').digest('hex');
  const sha16 = payloadSha256.slice(0, 16);
  const encoded = Buffer.from(canonical, 'utf8').toString('base64url');
  const total = Math.max(1, Math.ceil(encoded.length / maxChunk));
  const frames: string[] = [];

  for (let i = 0; i < total; i += 1) {
    const chunk = encoded.slice(i * maxChunk, (i + 1) * maxChunk);
    const body = `${AIRGAP_QR_FRAME_PREFIX}:${i + 1}/${total}:${sha16}:${chunk}`;
    const crc = crc32Hex(body);
    frames.push(`${AIRGAP_QR_FRAME_PREFIX}:${i + 1}/${total}:${sha16}:${crc}:${chunk}`);
  }
  return { payloadSha256, frameCount: total, frames };
}

export type DecodeAirGapQrResult<T = unknown> =
  | { ok: true; payload: T; payloadSha256: string; frameCount: number }
  | {
      ok: false;
      code:
        | typeof QR_FRAME_CORRUPTED_CODE
        | typeof QR_INCOMPLETE_FRAMES_CODE
        | typeof QR_PAYLOAD_DIGEST_MISMATCH_CODE;
      error: string;
    };

export function decodeAirGapQrFrames<T = unknown>(
  frames: readonly string[],
  expectedPayloadSha256?: string,
): DecodeAirGapQrResult<T> {
  if (!Array.isArray(frames) || frames.length === 0) {
    return { ok: false, code: QR_INCOMPLETE_FRAMES_CODE, error: 'No QR frames provided.' };
  }

  let expectedTotal: number | null = null;
  let expectedSha16: string | null = null;
  const chunks = new Map<number, string>();

  for (const raw of frames) {
    const parts = String(raw ?? '').trim().split(':');
    if (parts.length !== 5 || parts[0] !== AIRGAP_QR_FRAME_PREFIX) {
      return { ok: false, code: QR_FRAME_CORRUPTED_CODE, error: 'Invalid aosqr1 frame header.' };
    }
    const [, posStr, sha16, crc, chunk] = parts;
    const posMatch = posStr.match(/^(\d+)\/(\d+)$/);
    if (!posMatch || !/^[0-9a-f]{16}$/i.test(sha16) || !/^[0-9a-f]{8}$/i.test(crc)) {
      return { ok: false, code: QR_FRAME_CORRUPTED_CODE, error: 'Malformed aosqr1 frame metadata.' };
    }
    const idx = Number.parseInt(posMatch[1], 10);
    const total = Number.parseInt(posMatch[2], 10);
    if (idx < 1 || total < 1 || idx > total) {
      return { ok: false, code: QR_FRAME_CORRUPTED_CODE, error: `Frame index out of bounds (${idx}/${total}).` };
    }
    const recomputedCrc = crc32Hex(`${AIRGAP_QR_FRAME_PREFIX}:${idx}/${total}:${sha16}:${chunk}`);
    if (recomputedCrc !== crc.toLowerCase()) {
      return { ok: false, code: QR_FRAME_CORRUPTED_CODE, error: `CRC32 mismatch on QR frame ${idx}/${total}.` };
    }
    if (expectedTotal === null) expectedTotal = total;
    if (expectedSha16 === null) expectedSha16 = sha16.toLowerCase();
    if (total !== expectedTotal || sha16.toLowerCase() !== expectedSha16) {
      return { ok: false, code: QR_PAYLOAD_DIGEST_MISMATCH_CODE, error: 'Mixed QR frame streams detected.' };
    }
    chunks.set(idx, chunk);
  }

  if (expectedTotal === null || chunks.size < expectedTotal) {
    return {
      ok: false,
      code: QR_INCOMPLETE_FRAMES_CODE,
      error: `Missing QR frames (${chunks.size}/${expectedTotal ?? '?'} received).`,
    };
  }

  let joinedB64 = '';
  for (let i = 1; i <= expectedTotal; i += 1) {
    const part = chunks.get(i);
    if (part === undefined) {
      return { ok: false, code: QR_INCOMPLETE_FRAMES_CODE, error: `Missing QR frame ${i}/${expectedTotal}.` };
    }
    joinedB64 += part;
  }

  const canonical = Buffer.from(joinedB64, 'base64url').toString('utf8');
  const computedSha256 = createHash('sha256').update(canonical, 'utf8').digest('hex');
  if (computedSha256.slice(0, 16) !== expectedSha16) {
    return { ok: false, code: QR_PAYLOAD_DIGEST_MISMATCH_CODE, error: 'Reassembled QR payload SHA-256 prefix mismatch.' };
  }
  if (expectedPayloadSha256 && computedSha256 !== expectedPayloadSha256.toLowerCase()) {
    return { ok: false, code: QR_PAYLOAD_DIGEST_MISMATCH_CODE, error: 'Reassembled QR payload SHA-256 mismatch.' };
  }

  try {
    const payload = JSON.parse(canonical) as T;
    return { ok: true, payload, payloadSha256: computedSha256, frameCount: expectedTotal };
  } catch {
    return { ok: false, code: QR_FRAME_CORRUPTED_CODE, error: 'Reassembled QR payload is not valid JSON.' };
  }
}
