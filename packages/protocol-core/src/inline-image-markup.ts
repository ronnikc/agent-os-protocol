// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 54 / Sprint 54.0.2 (`P24`) — Direct In-Thread Image & Screenshot Markup Contract.
 *
 * Strict-CSP, zero-external-dependency validator and canonical sanitizer for inline
 * HTML5 `<canvas>` image/Playwright-screenshot annotations (`arrow`, `box`, `callout`, `crop`)
 * inside Desktop Threads and Hosted Threads.
 *
 * Security & usability invariants:
 * 1. Strict MIME allowlist (`image/png`, `image/jpeg`, `image/webp`) — explicitly rejects
 *    `image/svg+xml` (`415 UNSUPPORTED_MARKUP_IMAGE_TYPE`) to block SVG script/XSS vectors.
 * 2. Real PNG magic-byte verification (`89 50 4E 47 0D 0A 1A 0A`) and bounded payload size
 *    (`<= 8 MiB`) + bounded dimensions (`1..8192`) + bounded annotation operations (`<= 64`).
 * 3. Every callout text passes through `redactSensitiveText()` and `scanAndSanitizeUntrustedInput()`
 *    so secrets or prompt-injection payloads cannot smuggle through image callouts.
 * 4. Cryptographically binds `threadId`, `sourceArtifactId`, `sourceSha256`, and `annotatedSha256`.
 * 5. Cancelling inline markup ALWAYS preserves the operator's unsent composer draft verbatim.
 */

import { crc32, inflateSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { redactSensitiveText } from './guardrails.js';
import { scanAndSanitizeUntrustedInput } from './prompt-firewall.js';

export const INLINE_MARKUP_SCHEMA_VERSION = 'agent-os/inline-image-markup/v1' as const;
export const MAX_MARKUP_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_MARKUP_DIMENSION_PX = 8192;
export const MAX_MARKUP_OPERATIONS = 64;
export const MAX_CALLOUT_TEXT_LENGTH = 240;

export const ALLOWED_MARKUP_SOURCE_MIMES = Object.freeze([
  'image/png',
  'image/jpeg',
  'image/webp',
] as const);

export type AllowedMarkupSourceMime = (typeof ALLOWED_MARKUP_SOURCE_MIMES)[number];

export type MarkupErrorCode =
  | 'UNSUPPORTED_MARKUP_IMAGE_TYPE'
  | 'MARKUP_IMAGE_TOO_LARGE'
  | 'INVALID_PNG_MAGIC_BYTES'
  | 'INVALID_MARKUP_OPERATION'
  | 'INVALID_MARKUP_INPUT';

export class InlineMarkupError extends Error {
  constructor(
    public readonly code: MarkupErrorCode,
    message: string,
    public readonly status: number = 400,
  ) {
    super(`${code}: ${message}`);
    this.name = 'InlineMarkupError';
  }
}

export type MarkupOperation =
  | {
      kind: 'arrow';
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      color?: string;
    }
  | {
      kind: 'box';
      x: number;
      y: number;
      width: number;
      height: number;
      color?: string;
    }
  | {
      kind: 'callout';
      x: number;
      y: number;
      text: string;
      color?: string;
    }
  | {
      kind: 'crop';
      x: number;
      y: number;
      width: number;
      height: number;
    };

export interface InlineMarkupSubmissionInput {
  threadId: string;
  sourceArtifactId: string;
  sourceMimeType: string;
  sourceSha256: string;
  imageWidth: number;
  imageHeight: number;
  operations: readonly MarkupOperation[];
  annotatedPngBase64: string;
  followUpNote?: string;
  now?: string;
}

export interface ValidatedInlineMarkupArtifact {
  schemaVersion: typeof INLINE_MARKUP_SCHEMA_VERSION;
  threadId: string;
  sourceArtifactId: string;
  sourceMimeType: AllowedMarkupSourceMime;
  sourceSha256: string;
  outputMimeType: 'image/png';
  annotatedSha256: string;
  bindingSha256: string;
  annotatedByteLength: number;
  imageWidth: number;
  imageHeight: number;
  operations: MarkupOperation[];
  sanitizedFollowUpNote: string;
  redactionsApplied: number;
  injectionWarnings: string[];
  submittedWithoutReattach: true;
  createdAt: string;
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SHA256_RE = /^[a-f0-9]{64}$/;
const SAFE_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

function assertCoord(val: unknown, max: number, label: string): number {
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0 || val > max) {
    throw new InlineMarkupError('INVALID_MARKUP_OPERATION', `${label} must be a finite number in 0..${max}.`, 400);
  }
  return Math.round(val * 100) / 100;
}

function sanitizeColor(raw: unknown): string {
  if (typeof raw === 'string' && SAFE_COLOR_RE.test(raw.trim())) return raw.trim();
  return '#00e5d4';
}

export function sanitizeInlineCallout(text: string) {
  if (typeof text !== 'string' || !text.trim() || text.length > MAX_CALLOUT_TEXT_LENGTH) {
    throw new InlineMarkupError('INVALID_MARKUP_OPERATION', 'Expected a short callout.', 400);
  }
  const clean = redactSensitiveText(text.normalize('NFKC').trim());
  const scan = scanAndSanitizeUntrustedInput(clean.text, { source: 'inline_image_callout' });
  return scan.blocked || scan.findings.length ? '[removed]' : scan.sanitizedText.slice(0, MAX_CALLOUT_TEXT_LENGTH);
}

// Browser canvas exports are non-interlaced 8-bit images. Verify the structure,
// dimensions, checksums and decompressed scanlines before accepting pixels.
function verifyCanvasPng(bytes: Buffer, width: number, height: number): void {
  function invalid(): never { throw new InlineMarkupError('INVALID_PNG_MAGIC_BYTES', 'Invalid canvas PNG or dimensions.', 400); }
  if (width * height > 16_777_216 || !Number.isInteger(width) || !Number.isInteger(height)) invalid();
  const chunks: Buffer[] = [];
  let stride = 0;
  let count = 0;
  for (let i = 8; i + 12 <= bytes.length;) {
    if (++count > 4096) invalid();
    const len = bytes.readUInt32BE(i);
    const end = i + 8 + len;
    if (end + 4 > bytes.length || crc32(bytes.subarray(i + 4, end)) !== bytes.readUInt32BE(end)) invalid();
    const type = bytes.toString('latin1', i + 4, i + 8);
    const data = bytes.subarray(i + 8, end);
    if (i === 8) {
      if (type !== 'IHDR' || len !== 13 || data.readUInt32BE(0) !== width || data.readUInt32BE(4) !== height ||
        data[8] !== 8 || data[10] || data[11] || data[12]) invalid();
      const channels = [1, 0, 3, 0, 2, 0, 4][data[9]!];
      if (!channels) invalid();
      stride = channels * width + 1;
    } else if (type === 'IDAT') chunks.push(data);
    else if (type === 'IEND') {
      if (len || end + 4 !== bytes.length || !chunks.length) invalid();
      let raw: Buffer;
      try { raw = inflateSync(Buffer.concat(chunks), { maxOutputLength: stride * height }); }
      catch { return invalid(); }
      if (raw.length !== stride * height) invalid();
      for (let row = 0; row < raw.length; row += stride) if (raw[row]! > 4) invalid();
      return;
    } else if (!['sRGB', 'gAMA', 'cHRM', 'pHYs', 'iCCP', 'cICP'].includes(type) || len > 8192 || chunks.length) invalid();
    i = end + 4;
  }
  invalid();
}

export function validateInlineImageMarkup(input: InlineMarkupSubmissionInput): ValidatedInlineMarkupArtifact {
  const threadId = String(input.threadId || '').trim();
  const sourceArtifactId = String(input.sourceArtifactId || '').trim();
  if (!threadId || threadId.length > 128 || !sourceArtifactId || sourceArtifactId.length > 160) {
    throw new InlineMarkupError('INVALID_MARKUP_INPUT', 'threadId and sourceArtifactId are required.', 400);
  }

  const mime = String(input.sourceMimeType || '').trim().toLowerCase();
  if (!(ALLOWED_MARKUP_SOURCE_MIMES as readonly string[]).includes(mime)) {
    throw new InlineMarkupError(
      'UNSUPPORTED_MARKUP_IMAGE_TYPE',
      `Source image MIME "${mime || 'empty'}" is not allowed (strict allowlist: ${ALLOWED_MARKUP_SOURCE_MIMES.join(', ')}; SVG is blocked).`,
      415,
    );
  }

  const sourceSha = String(input.sourceSha256 || '').trim().toLowerCase();
  if (!SHA256_RE.test(sourceSha)) {
    throw new InlineMarkupError('INVALID_MARKUP_INPUT', 'sourceSha256 must be a 64-character lowercase SHA-256 hex digest.', 400);
  }

  if (
    !Number.isSafeInteger(input.imageWidth) ||
    !Number.isSafeInteger(input.imageHeight) ||
    input.imageWidth < 1 ||
    input.imageHeight < 1 ||
    input.imageWidth > MAX_MARKUP_DIMENSION_PX ||
    input.imageHeight > MAX_MARKUP_DIMENSION_PX
  ) {
    throw new InlineMarkupError(
      'INVALID_MARKUP_INPUT',
      `imageWidth and imageHeight must be integers in 1..${MAX_MARKUP_DIMENSION_PX}.`,
      400,
    );
  }

  if (!Array.isArray(input.operations) || input.operations.length === 0 || input.operations.length > MAX_MARKUP_OPERATIONS) {
    throw new InlineMarkupError(
      'INVALID_MARKUP_OPERATION',
      `operations must contain 1..${MAX_MARKUP_OPERATIONS} annotation primitives.`,
      400,
    );
  }

  const rawBase64 = String(input.annotatedPngBase64 || '').replace(/^data:image\/png;base64,/i, '').trim();
  if (rawBase64.length > Math.ceil(MAX_MARKUP_IMAGE_BYTES / 3) * 4) {
    throw new InlineMarkupError('MARKUP_IMAGE_TOO_LARGE', 'Encoded PNG exceeds the input limit.', 413);
  }
  if (!rawBase64 || !/^[A-Za-z0-9+/=]+$/.test(rawBase64)) {
    throw new InlineMarkupError('INVALID_PNG_MAGIC_BYTES', 'annotatedPngBase64 must be valid base64 PNG data.', 400);
  }
  const pngBytes = Buffer.from(rawBase64, 'base64');
  if (pngBytes.byteLength > MAX_MARKUP_IMAGE_BYTES) {
    throw new InlineMarkupError(
      'MARKUP_IMAGE_TOO_LARGE',
      `Annotated PNG (${pngBytes.byteLength} bytes) exceeds ${MAX_MARKUP_IMAGE_BYTES} byte limit.`,
      413,
    );
  }
  if (pngBytes.toString('base64') !== rawBase64 || pngBytes.byteLength < PNG_MAGIC.byteLength || !pngBytes.subarray(0, 8).equals(PNG_MAGIC)) {
    throw new InlineMarkupError(
      'INVALID_PNG_MAGIC_BYTES',
      'Annotated output bytes do not carry a valid PNG file header.',
      400,
    );
  }

  let redactionsApplied = 0;
  const injectionWarnings: string[] = [];
  const sanitizedOps: MarkupOperation[] = [];

  for (const op of input.operations) {
    if (!op || typeof op !== 'object') {
      throw new InlineMarkupError('INVALID_MARKUP_OPERATION', 'Annotation operation must be an object.', 400);
    }
    if (op.kind === 'arrow') {
      sanitizedOps.push({
        kind: 'arrow',
        x1: assertCoord(op.x1, input.imageWidth, 'arrow.x1'),
        y1: assertCoord(op.y1, input.imageHeight, 'arrow.y1'),
        x2: assertCoord(op.x2, input.imageWidth, 'arrow.x2'),
        y2: assertCoord(op.y2, input.imageHeight, 'arrow.y2'),
        color: sanitizeColor(op.color),
      });
    } else if (op.kind === 'box') {
      const x = assertCoord(op.x, input.imageWidth, 'box.x');
      const y = assertCoord(op.y, input.imageHeight, 'box.y');
      const width = assertCoord(op.width, input.imageWidth - x, 'box.width');
      const height = assertCoord(op.height, input.imageHeight - y, 'box.height');
      if (width <= 0 || height <= 0) {
        throw new InlineMarkupError('INVALID_MARKUP_OPERATION', 'box width and height must be > 0.', 400);
      }
      sanitizedOps.push({ kind: 'box', x, y, width, height, color: sanitizeColor(op.color) });
    } else if (op.kind === 'crop') {
      const x = assertCoord(op.x, input.imageWidth, 'crop.x');
      const y = assertCoord(op.y, input.imageHeight, 'crop.y');
      const width = assertCoord(op.width, input.imageWidth - x, 'crop.width');
      const height = assertCoord(op.height, input.imageHeight - y, 'crop.height');
      if (width < 8 || height < 8) {
        throw new InlineMarkupError('INVALID_MARKUP_OPERATION', 'crop width and height must be >= 8px.', 400);
      }
      sanitizedOps.push({ kind: 'crop', x, y, width, height });
    } else if (op.kind === 'callout') {
      const x = assertCoord(op.x, input.imageWidth, 'callout.x');
      const y = assertCoord(op.y, input.imageHeight, 'callout.y');
      const rawText = String(op.text ?? '').trim();
      if (!rawText || rawText.length > MAX_CALLOUT_TEXT_LENGTH) {
        throw new InlineMarkupError(
          'INVALID_MARKUP_OPERATION',
          `callout.text must be 1..${MAX_CALLOUT_TEXT_LENGTH} characters.`,
          400,
        );
      }
      const scrubbed = redactSensitiveText(rawText);
      if (scrubbed.redacted) redactionsApplied += 1;
      const scanned = scanAndSanitizeUntrustedInput(scrubbed.text, { source: 'inline_image_callout' });
      if (scanned.blocked || scanned.findings.length > 0) {
        injectionWarnings.push(...scanned.findings.map((f) => f.category));
      }
      sanitizedOps.push({
        kind: 'callout',
        x,
        y,
        text: sanitizeInlineCallout(rawText),
        color: sanitizeColor(op.color),
      });
    } else {
      throw new InlineMarkupError('INVALID_MARKUP_OPERATION', `Unknown markup kind "${String((op as { kind?: unknown }).kind)}".`, 400);
    }
  }

  const rawNote = String(input.followUpNote ?? '').trim();
  const scrubbedNote = redactSensitiveText(rawNote);
  if (scrubbedNote.redacted) redactionsApplied += 1;
  const scannedNote = scrubbedNote.text
    ? scanAndSanitizeUntrustedInput(scrubbedNote.text, { source: 'inline_markup_note' })
    : null;
  if (scannedNote && (scannedNote.blocked || scannedNote.findings.length > 0)) {
    injectionWarnings.push(...scannedNote.findings.map((f) => f.category));
  }

  const crops = sanitizedOps.filter(op => op.kind === 'crop');
  if (crops.length > 1) throw new InlineMarkupError('INVALID_MARKUP_OPERATION', 'Use a single output crop.', 400);
  verifyCanvasPng(pngBytes, crops[0]?.width ?? input.imageWidth, crops[0]?.height ?? input.imageHeight);
  const annotatedSha256 = createHash('sha256').update(pngBytes).digest('hex');

  return {
    schemaVersion: INLINE_MARKUP_SCHEMA_VERSION,
    threadId,
    sourceArtifactId,
    sourceMimeType: mime as AllowedMarkupSourceMime,
    sourceSha256: sourceSha,
    outputMimeType: 'image/png',
    annotatedSha256,
    bindingSha256: createHash('sha256').update(JSON.stringify([
      INLINE_MARKUP_SCHEMA_VERSION, threadId, sourceArtifactId, mime, sourceSha,
      input.imageWidth, input.imageHeight, sanitizedOps, annotatedSha256,
    ])).digest('hex'),
    annotatedByteLength: pngBytes.byteLength,
    imageWidth: input.imageWidth,
    imageHeight: input.imageHeight,
    operations: sanitizedOps,
    sanitizedFollowUpNote: scannedNote ? scannedNote.sanitizedText.slice(0, 1000) : '',
    redactionsApplied,
    injectionWarnings: [...new Set(injectionWarnings)],
    submittedWithoutReattach: true,
    createdAt: input.now ?? new Date().toISOString(),
  };
}

/**
 * Cancelling an inline markup session ALWAYS preserves the operator's unsent composer draft verbatim.
 */
export function cancelInlineMarkupPreservingDraft(existingComposerDraft: string): {
  cancelled: true;
  composerDraftPreserved: string;
} {
  return {
    cancelled: true,
    composerDraftPreserved: String(existingComposerDraft ?? ''),
  };
}

// Revalidate at the actual message write boundary. Only the sanitized fields and
// validated PNG survive. This binds the client's source digest, not ownership of an external file.
export function checkedThreadMarkup(threadId: string, raw: unknown) {
  const m = raw as InlineMarkupSubmissionInput & { bindingSha256?: string };
  if (!m || typeof m !== 'object' || m.threadId !== threadId || typeof m.annotatedPngBase64 !== 'string' ||
      m.annotatedPngBase64.length > 710_000 || typeof m.sourceSha256 !== 'string' ||
      m.sourceArtifactId !== 'image-' + m.sourceSha256) {
    throw new InlineMarkupError('INVALID_MARKUP_INPUT', 'Invalid thread attachment or encoded size.', 400);
  }
  const checked = validateInlineImageMarkup({ ...m, now: undefined, followUpNote: undefined, threadId });
  if (checked.bindingSha256 !== m.bindingSha256 || checked.redactionsApplied || checked.injectionWarnings.length ||
      checked.annotatedByteLength > 512 * 1024) {
    throw new InlineMarkupError('INVALID_MARKUP_INPUT', 'Attachment changed or requires sanitization.', 400);
  }
  return { ...checked, annotatedPngBase64: m.annotatedPngBase64.replace(/^data:image\/png;base64,/i, '').trim() };
}
