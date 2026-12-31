// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 57 / Sprint 57.0.2 (`V9-09`, `V9-11`) — Shared Rich Artifact Preview,
 * Defense-in-Depth HTML Sanitization, HTTP Byte Range Parsing, and Mention Extraction.
 *
 * Security invariants:
 * - Untrusted HTML previews are sanitized server-side BEFORE entering a credential-free
 *   `<iframe sandbox="">` (zero `allow-scripts`, zero `allow-same-origin`, zero remote subresources).
 * - Decoded preview payloads are strictly size-capped; unsupported formats degrade to
 *   explicit Safe Download (`Content-Disposition: attachment`).
 * - HTTP `Range` parsing rejects malformed or unsatisfiable ranges deterministically.
 */

export type ArtifactPreviewKind =
  | 'markdown'
  | 'html'
  | 'pdf'
  | 'image'
  | 'audio'
  | 'video'
  | 'unsupported';

export const MAX_PREVIEW_TEXT_BYTES = 512 * 1024; // 512 KiB
export const MAX_PREVIEW_MEDIA_BYTES = 10 * 1024 * 1024; // 10 MiB
export const MAX_THUMBNAIL_BYTES = 512 * 1024; // 512 KiB

export interface ArtifactPreviewClassification {
  kind: ArtifactPreviewKind;
  mimeType: string;
  supportsInlinePreview: boolean;
  supportsRange: boolean;
  maxPreviewBytes: number;
  safeDownloadOnly: boolean;
}

const MIME_BY_EXT: Record<string, string> = {
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.txt': 'text/plain',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};

export function normalizeAttachmentMime(rawMime: string | undefined | null, fileName: string): string {
  const cleanMime = String(rawMime ?? '')
    .split(';')[0]
    ?.trim()
    .toLowerCase();
  if (cleanMime && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(cleanMime) && cleanMime !== 'application/octet-stream') {
    return cleanMime;
  }
  const lower = String(fileName ?? '').trim().toLowerCase();
  const dot = lower.lastIndexOf('.');
  if (dot >= 0) {
    const ext = lower.slice(dot);
    if (MIME_BY_EXT[ext]) return MIME_BY_EXT[ext]!;
  }
  return cleanMime || 'application/octet-stream';
}

export function classifyArtifactPreview(
  rawMime: string | undefined | null,
  fileName: string,
  byteLength?: number,
): ArtifactPreviewClassification {
  const mime = normalizeAttachmentMime(rawMime, fileName);
  const lowerName = String(fileName ?? '').toLowerCase();
  let kind: ArtifactPreviewKind = 'unsupported';
  let maxPreviewBytes = MAX_PREVIEW_TEXT_BYTES;

  if (mime === 'text/markdown' || lowerName.endsWith('.md') || lowerName.endsWith('.markdown')) {
    kind = 'markdown';
    maxPreviewBytes = MAX_PREVIEW_TEXT_BYTES;
  } else if (mime === 'text/html' || mime === 'application/xhtml+xml' || lowerName.endsWith('.html') || lowerName.endsWith('.htm')) {
    kind = 'html';
    maxPreviewBytes = MAX_PREVIEW_TEXT_BYTES;
  } else if (mime === 'application/pdf' || lowerName.endsWith('.pdf')) {
    kind = 'pdf';
    maxPreviewBytes = MAX_PREVIEW_MEDIA_BYTES;
  } else if (mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/webp' || mime === 'image/gif') {
    // SVG is intentionally excluded from inline image preview (safe download only) to eliminate active SVG scripting risks.
    kind = 'image';
    maxPreviewBytes = MAX_PREVIEW_MEDIA_BYTES;
  } else if (mime.startsWith('audio/')) {
    kind = 'audio';
    maxPreviewBytes = MAX_PREVIEW_MEDIA_BYTES;
  } else if (mime.startsWith('video/')) {
    kind = 'video';
    maxPreviewBytes = MAX_PREVIEW_MEDIA_BYTES;
  }

  const exceedsCap = typeof byteLength === 'number' && Number.isFinite(byteLength) && byteLength > maxPreviewBytes;
  const safeDownloadOnly = kind === 'unsupported' || exceedsCap;
  return {
    kind,
    mimeType: mime,
    supportsInlinePreview: !safeDownloadOnly,
    supportsRange: kind === 'audio' || kind === 'video' || kind === 'pdf' || kind === 'image',
    maxPreviewBytes,
    safeDownloadOnly,
  };
}

export const SANDBOXED_HTML_PREVIEW_CSP =
  "default-src 'none'; script-src 'none'; connect-src 'none'; img-src 'none'; media-src 'none'; object-src 'none'; frame-src 'none'; font-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

/**
 * Defense-in-depth HTML sanitizer for isolated `<iframe sandbox="">` artifact previews.
 * Guarantees:
 * - Zero `<script>`, `<iframe>`, `<object>`, `<embed>`, `<applet>`, `<link>`, `<base>`, `<meta>`, `<form>`, `<svg>`, `<math>` elements.
 * - Zero `on*` inline event handlers.
 * - Zero `javascript:`, `vbscript:`, `data:`, `http:`, `https:`, or protocol-relative `//` URLs (zero remote subresources!).
 * - Zero CSS `@import` or external `url(...)` rules.
 * - Enforces byte cap (`MAX_PREVIEW_TEXT_BYTES`).
 */
export function sanitizeHtmlForSandboxedPreview(rawHtml: string, maxBytes = MAX_PREVIEW_TEXT_BYTES): string {
  const inputBuf = Buffer.from(String(rawHtml ?? ''), 'utf8');
  const sliced = inputBuf.byteLength > maxBytes ? inputBuf.subarray(0, maxBytes).toString('utf8') : inputBuf.toString('utf8');

  let cleaned = sliced
    // Strip dangerous container tags together with their contents
    .replace(/<(script|iframe|frame|frameset|object|embed|applet|noscript|template|svg|math|form|textarea|select|button|input)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    // Strip self-closing or unclosed dangerous tags
    .replace(/<\/?(script|iframe|frame|frameset|object|embed|applet|link|base|meta|svg|math|form|input|button|textarea|select)\b[^>]*>/gi, '')
    // Strip external CSS @import and url(...) references inside <style> blocks
    .replace(/@import\b[^;]*;?/gi, '')
    .replace(/url\s*\(\s*['"]?\s*(?:https?:|\/\/|data:|javascript:|vbscript:)[^)]*\)/gi, 'none')
    // Strip all inline event handlers (quoted and unquoted)
    .replace(/\s+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    // Strip srcdoc / srcset / ping / poster / action / formaction attributes unconditionally
    .replace(/\s+(?:srcdoc|srcset|ping|poster|action|formaction|xlink:href)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    // Neutralize src and href pointing to scripts, data, or any remote origin (zero remote subresources!)
    .replace(/\s+(src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi, (_m, attr: string, d?: string, s?: string, u?: string) => {
      const val = (d ?? s ?? u ?? '').trim();
      if (attr.toLowerCase() === 'href' && /^#[A-Za-z0-9_.:-]+$/.test(val)) {
        return ` href="${val}"`;
      }
      return '';
    });

  // Extract body if full document, otherwise wrap fragment cleanly
  const bodyMatch = cleaned.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  const inner = bodyMatch ? bodyMatch[1]! : cleaned.replace(/<\/?(?:!doctype|html|head|body)\b[^>]*>/gi, '');

  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${SANDBOXED_HTML_PREVIEW_CSP}">`,
    '<style>html,body{margin:0;padding:12px;background:#0f172a;color:#e2e8f0;font:14px/1.55 system-ui,-apple-system,sans-serif;overflow-wrap:anywhere;}pre,code{font-family:ui-monospace,monospace;background:#1e293b;padding:2px 5px;border-radius:4px;}table{border-collapse:collapse;max-width:100%;}th,td{border:1px solid #334155;padding:6px 8px;text-align:left;}</style>',
    '</head>',
    '<body>',
    inner,
    '</body>',
    '</html>',
  ].join('\n');
}

export type HttpByteRangeParseResult =
  | { kind: 'none' }
  | { kind: 'range'; start: number; end: number; length: number }
  | { kind: 'unsatisfiable' };

/**
 * Parses single-range HTTP `Range: bytes=start-end` / `bytes=start-` / `bytes=-suffix` headers.
 */
export function parseHttpByteRange(
  rangeHeader: string | string[] | undefined | null,
  totalLength: number,
): HttpByteRangeParseResult {
  const raw = Array.isArray(rangeHeader) ? rangeHeader[0] : rangeHeader;
  if (!raw || !raw.trim()) return { kind: 'none' };
  const trimmed = raw.trim();
  if (!trimmed.toLowerCase().startsWith('bytes=')) return { kind: 'unsatisfiable' };
  const spec = trimmed.slice(6).trim();
  // Reject multi-range specs cleanly or unsatisfiable specs
  if (!spec || spec.includes(',')) return { kind: 'unsatisfiable' };
  if (totalLength <= 0) return { kind: 'unsatisfiable' };

  const dashIdx = spec.indexOf('-');
  if (dashIdx < 0) return { kind: 'unsatisfiable' };
  const startStr = spec.slice(0, dashIdx).trim();
  const endStr = spec.slice(dashIdx + 1).trim();

  if (!startStr && !endStr) return { kind: 'unsatisfiable' };

  let start: number;
  let end: number;

  if (!startStr) {
    // Suffix byte range: bytes=-N
    if (!/^\d+$/.test(endStr)) return { kind: 'unsatisfiable' };
    const suffix = Number.parseInt(endStr, 10);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: 'unsatisfiable' };
    start = Math.max(0, totalLength - suffix);
    end = totalLength - 1;
  } else {
    if (!/^\d+$/.test(startStr)) return { kind: 'unsatisfiable' };
    start = Number.parseInt(startStr, 10);
    if (!Number.isSafeInteger(start) || start < 0 || start >= totalLength) {
      return { kind: 'unsatisfiable' };
    }
    if (!endStr) {
      end = totalLength - 1;
    } else {
      if (!/^\d+$/.test(endStr)) return { kind: 'unsatisfiable' };
      end = Math.min(totalLength - 1, Number.parseInt(endStr, 10));
      if (!Number.isSafeInteger(end) || end < start) return { kind: 'unsatisfiable' };
    }
  }

  return { kind: 'range', start, end, length: end - start + 1 };
}

/**
 * Extracts bounded unique `@mention` handles/DIDs from message text (e.g., `@alice`, `@did:ccd:alice`, `@agent-1`).
 */
export function extractMentionTokens(content: string, maxMentions = 20): string[] {
  if (typeof content !== 'string' || !content.includes('@')) return [];
  const found = new Set<string>();
  const re = /(?:^|[\s([{"'`])@([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(content)) !== null) {
    const token = match[1]!.replace(/[.,;:!?]+$/, '');
    if (token) found.add(token);
    if (found.size >= maxMentions) break;
  }
  return [...found];
}

export function sanitizeDownloadFilename(name: string): string {
  const cleaned = String(name ?? 'artifact')
    .replace(/[\r\n\0/\\"]/g, '_')
    .trim()
    .slice(0, 120);
  return cleaned || 'artifact';
}
