// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Pure-Node Zero-Python Document Extractors (`@agent-os/knowledge-engine`).
 *
 * Extracts clean Markdown from `.md`, `.txt`, `.html`, `.csv`, `.tsv`, `.json`, `.yaml`,
 * `.docx`, `.odt`, and `.pdf` natively using Node built-ins (`node:zlib`) with a hard
 * 25 MB compressed/uncompressed byte cap against zip-bomb OOM attacks (R7-02).
 */

import { readFile } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { inflateRawSync, inflateSync } from 'node:zlib';
import { sanitizeMarkdown } from './sanitizers.js';

export const MAX_EXTRACTION_BYTES = 25 * 1024 * 1024;

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

export function extractHtmlToMarkdown(html: string): string {
  let out = html
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, '')
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, '')
    .replace(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi, '\n# $1\n\n')
    .replace(/<h2\b[^>]*>([\s\S]*?)<\/h2>/gi, '\n## $1\n\n')
    .replace(/<h3\b[^>]*>([\s\S]*?)<\/h3>/gi, '\n### $1\n\n')
    .replace(/<h4\b[^>]*>([\s\S]*?)<\/h4>/gi, '\n#### $1\n\n')
    .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, '- $1\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|section|article|tr|blockquote)>/gi, '\n\n')
    .replace(/<td\b[^>]*>([\s\S]*?)<\/td>/gi, ' $1 |')
    .replace(/<th\b[^>]*>([\s\S]*?)<\/th>/gi, ' **$1** |')
    .replace(/<[^>]+>/g, '');
  out = decodeHtmlEntities(out).replace(/\n{3,}/g, '\n\n').trim();
  return sanitizeMarkdown(out);
}

export function extractCsvToMarkdown(raw: string, delimiter = ','): string {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inQuotes) {
      if (ch === '"' && raw[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell.trim());
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && raw[i + 1] === '\n') i++;
      row.push(cell.trim());
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell.trim());
    if (row.some((c) => c.length > 0)) rows.push(row);
  }

  if (rows.length === 0) return '';
  const colCount = Math.max(...rows.map((r) => r.length));
  const esc = (s: string) => s.replace(/\|/g, '\\|');
  const header = Array.from({ length: colCount }, (_, i) => esc(rows[0][i] ?? `col_${i + 1}`));
  const lines = [
    `| ${header.join(' | ')} |`,
    `| ${header.map(() => '---').join(' | ')} |`,
  ];
  for (let r = 1; r < rows.length; r++) {
    const cells = Array.from({ length: colCount }, (_, i) => esc(rows[r][i] ?? ''));
    lines.push(`| ${cells.join(' | ')} |`);
  }
  return sanitizeMarkdown(lines.join('\n'));
}

/**
 * Pure-Node ZIP entry reader (supports Stored=0 and Deflate=8) with strict uncompressed size cap.
 */
function extractZipEntryText(buf: Buffer, targetFileNames: string[]): string | null {
  if (buf.length > MAX_EXTRACTION_BYTES) {
    throw new Error(`Archive exceeds max extraction size (${MAX_EXTRACTION_BYTES} bytes).`);
  }
  const wanted = new Set(targetFileNames.map((n) => n.toLowerCase()));
  // Walk ZIP local file headers (signature 0x04034b50) and central directory (0x02014b50)
  // Prefer central directory for accurate compressed sizes when data descriptors are used.
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }

  if (eocdOffset >= 0) {
    const cdSize = buf.readUInt32LE(eocdOffset + 12);
    const cdOffset = buf.readUInt32LE(eocdOffset + 16);
    let pos = cdOffset;
    const end = Math.min(buf.length, cdOffset + cdSize);
    while (pos + 46 <= end && buf.readUInt32LE(pos) === 0x02014b50) {
      const compression = buf.readUInt16LE(pos + 10);
      const compSize = buf.readUInt32LE(pos + 20);
      const uncompSize = buf.readUInt32LE(pos + 24);
      const nameLen = buf.readUInt16LE(pos + 28);
      const extraLen = buf.readUInt16LE(pos + 30);
      const commentLen = buf.readUInt16LE(pos + 32);
      const localHeaderOffset = buf.readUInt32LE(pos + 42);
      const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');

      if (wanted.has(name.toLowerCase())) {
        if (uncompSize > MAX_EXTRACTION_BYTES) {
          throw new Error(`ZIP entry "${name}" exceeds uncompressed safety cap (${MAX_EXTRACTION_BYTES} bytes).`);
        }
        if (localHeaderOffset + 30 <= buf.length && buf.readUInt32LE(localHeaderOffset) === 0x04034b50) {
          const lNameLen = buf.readUInt16LE(localHeaderOffset + 26);
          const lExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
          const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
          const compressed = buf.subarray(dataStart, dataStart + compSize);
          if (compression === 0) return compressed.toString('utf8');
          if (compression === 8) {
            const inflated = inflateRawSync(compressed, { maxOutputLength: MAX_EXTRACTION_BYTES });
            return inflated.toString('utf8');
          }
        }
      }
      pos += 46 + nameLen + extraLen + commentLen;
    }
  }
  return null;
}

export function extractDocxBufferToMarkdown(buf: Buffer): string {
  const xml = extractZipEntryText(buf, ['word/document.xml', 'content.xml']);
  if (!xml) {
    throw new Error('Could not locate word/document.xml or content.xml inside document archive.');
  }
  const text = decodeHtmlEntities(
    xml
      .replace(/<\/(?:w:p|text:p|text:h)>/gi, '\n\n')
      .replace(/<(?:w:br|w:tab)[^>]*\/?>/gi, ' ')
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return sanitizeMarkdown(text);
}

function unescapePdfString(s: string): string {
  return s
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\\(/g, '(')
    .replace(/\\\)/g, ')')
    .replace(/\\\\/g, '\\');
}

function extractPdfOperators(textStream: string): string[] {
  const pieces: string[] = [];
  const tjRe = /\(((?:\\.|[^\\()])*)\)\s*Tj/g;
  let m: RegExpExecArray | null;
  while ((m = tjRe.exec(textStream)) !== null) {
    const txt = unescapePdfString(m[1]).trim();
    if (txt) pieces.push(txt);
  }
  const tjArrRe = /\[([^\]]+)\]\s*TJ/g;
  while ((m = tjArrRe.exec(textStream)) !== null) {
    const inner = m[1];
    const strRe = /\(((?:\\.|[^\\()])*)\)/g;
    let sm: RegExpExecArray | null;
    let combined = '';
    while ((sm = strRe.exec(inner)) !== null) {
      combined += unescapePdfString(sm[1]);
    }
    if (combined.trim()) pieces.push(combined.trim());
  }
  return pieces;
}

export function extractPdfBufferToMarkdown(buf: Buffer): string {
  if (buf.length > MAX_EXTRACTION_BYTES) {
    throw new Error(`PDF exceeds max extraction size (${MAX_EXTRACTION_BYTES} bytes).`);
  }
  const latin1 = buf.toString('latin1');
  const extracted: string[] = [];

  // 1. Direct uncompressed text operators
  extracted.push(...extractPdfOperators(latin1));

  // 2. FlateDecode compressed content streams
  const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let m: RegExpExecArray | null;
  while ((m = streamRe.exec(latin1)) !== null) {
    const rawStream = Buffer.from(m[1], 'latin1');
    try {
      const inflated = inflateSync(rawStream, { maxOutputLength: MAX_EXTRACTION_BYTES }).toString('latin1');
      extracted.push(...extractPdfOperators(inflated));
    } catch {
      /* non-flate or image stream */
    }
  }

  const deduped = [...new Set(extracted)];
  return sanitizeMarkdown(deduped.join('\n\n').trim());
}

/**
 * Pure-Node extraction from an in-memory buffer + filename/extension.
 */
export function extractBufferToMarkdown(buffer: Buffer, fileName: string): string {
  if (buffer.length > MAX_EXTRACTION_BYTES) {
    throw new Error(`File "${fileName}" exceeds ${MAX_EXTRACTION_BYTES} byte limit.`);
  }
  const ext = extname(fileName).toLowerCase();
  if (ext === '.md' || ext === '.txt' || ext === '.log') {
    return sanitizeMarkdown(buffer.toString('utf8'));
  }
  if (ext === '.html' || ext === '.htm') {
    return extractHtmlToMarkdown(buffer.toString('utf8'));
  }
  if (ext === '.csv') {
    return extractCsvToMarkdown(buffer.toString('utf8'), ',');
  }
  if (ext === '.tsv') {
    return extractCsvToMarkdown(buffer.toString('utf8'), '\t');
  }
  if (ext === '.json') {
    const raw = buffer.toString('utf8');
    try {
      const pretty = JSON.stringify(JSON.parse(raw), null, 2);
      return sanitizeMarkdown(`# ${basename(fileName)}\n\n\`\`\`json\n${pretty}\n\`\`\``);
    } catch {
      return sanitizeMarkdown(raw);
    }
  }
  if (ext === '.yaml' || ext === '.yml') {
    return sanitizeMarkdown(`# ${basename(fileName)}\n\n\`\`\`yaml\n${buffer.toString('utf8')}\n\`\`\``);
  }
  if (ext === '.docx' || ext === '.odt') {
    return extractDocxBufferToMarkdown(buffer);
  }
  if (ext === '.pdf') {
    return extractPdfBufferToMarkdown(buffer);
  }
  return sanitizeMarkdown(buffer.toString('utf8'));
}

export async function extractDocumentToMarkdown(filePath: string): Promise<string> {
  const buf = await readFile(filePath);
  return extractBufferToMarkdown(buf, filePath);
}
