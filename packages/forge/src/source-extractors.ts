// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Pure-Node source extractors for the Forge dataset compiler
 * (`@agent-os/forge`, Phase 37 — Sprint 37.2.0 / AO-37B). Zero dependencies.
 *
 * - `htmlToText`: drops script/style/head/comments, keeps headings, list items and
 *   paragraph breaks, decodes named + numeric entities.
 * - `extractPdfText`: minimal PDF text extraction — parses stream objects, inflates
 *   `FlateDecode` streams with `node:zlib` (bounded output), and extracts `Tj` / `TJ` /
 *   `'` / `"` string operands (literal and hex strings, UTF-16BE BOM aware). Never throws.
 * - `chunkSourceCode`: symbol-level chunks (functions / classes / methods / types) for
 *   TS/JS (brace tracking with string, template, comment and regex-literal awareness),
 *   Python (indent tracking with triple-quoted strings), Go and Rust (brace tracking),
 *   with a hard per-chunk size cap.
 * - `extractImportSpecifiers` + `resolveRelativeImport`: file-level import neighborhoods.
 */

import { inflateRawSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------------------
// HTML
// ---------------------------------------------------------------------------

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '©', reg: '®', trade: '™',
  mdash: '—', ndash: '–', hellip: '…', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', laquo: '«',
  raquo: '»', euro: '€', pound: '£', yen: '¥', cent: '¢', sect: '§', para: '¶', middot: '·',
  bull: '•', deg: '°', plusmn: '±', times: '×', divide: '÷', larr: '←', rarr: '→', uarr: '↑',
  darr: '↓', harr: '↔', ensp: ' ', emsp: ' ', thinsp: ' ', shy: '', zwnj: '', zwj: '',
  iexcl: '¡', iquest: '¿', auml: 'ä', ouml: 'ö', uuml: 'ü', Auml: 'Ä', Ouml: 'Ö', Uuml: 'Ü',
  szlig: 'ß', eacute: 'é', egrave: 'è', aacute: 'á', agrave: 'à', oslash: 'ø', aring: 'å',
  aelig: 'æ', Oslash: 'Ø', Aring: 'Å', AElig: 'Æ', ccedil: 'ç', ntilde: 'ñ',
};

export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[A-Za-z][A-Za-z0-9]{1,31});?/g, (m, body: string) => {
    if (body[0] === '#') {
      const cp = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return '\uFFFD';
      return String.fromCodePoint(cp);
    }
    const v = NAMED_ENTITIES[body];
    return v === undefined ? m : v;
  });
}

/** Converts HTML to readable plain text with Markdown-style headings and list markers. */
export function htmlToText(html: string): string {
  let s = String(html);
  s = s.replace(/<!--[\s\S]*?(?:-->|$)/g, ' ');
  s = s.replace(/<!\[CDATA\[[\s\S]*?(?:\]\]>|$)/g, ' ');
  s = s.replace(/<!doctype[^>]*>/gi, ' ');
  for (const tag of ['script', 'style', 'head', 'noscript', 'template', 'svg', 'iframe', 'object']) {
    s = s.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?(?:</${tag}\\s*>|$)`, 'gi'), ' ');
  }
  s = s.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi, (_m, level: string, inner: string) => {
    const text = inner.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    return `\n\n${'#'.repeat(Number(level))} ${text}\n\n`;
  });
  s = s.replace(/<li\b[^>]*>/gi, '\n- ');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/?(?:p|div|section|article|header|footer|main|aside|nav|blockquote|pre|table|thead|tbody|tfoot|tr|ul|ol|dl|dt|dd|figure|figcaption|form|fieldset|address|details|summary|hr)\b[^>]*>/gi, '\n\n');
  s = s.replace(/<\/?(?:td|th)\b[^>]*>/gi, ' \t ');
  s = s.replace(/<[^>]*>/g, ' ');
  s = decodeHtmlEntities(s);
  s = s
    .split('\n')
    .map((line) => line.replace(/[ \t\u00a0]+/g, ' ').trim())
    .join('\n');
  s = s.replace(/\n{3,}/g, '\n\n').trim();
  return s;
}

/** Light Markdown normalization (front-matter removed, whitespace collapsed). */
export function markdownToText(md: string): string {
  let s = String(md).replace(/\r\n?/g, '\n');
  s = s.replace(/^---\n[\s\S]*?\n---\n/, '');
  s = s.replace(/<!--[\s\S]*?-->/g, '');
  return s.replace(/\n{3,}/g, '\n\n').trim();
}

// ---------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------

export interface PdfExtractionResult {
  text: string;
  pages: number;
  streams: number;
  decodedStreams: number;
  reason?: string;
}

const PDF_MAX_STREAMS = 2000;
const PDF_MAX_INFLATED_BYTES = 16 * 1024 * 1024;
const PDF_MAX_TEXT_CHARS = 2 * 1024 * 1024;

function inflateBounded(data: Buffer): Buffer | null {
  const opts = { maxOutputLength: PDF_MAX_INFLATED_BYTES };
  try {
    return inflateSync(data, opts);
  } catch {
    try {
      return inflateRawSync(data, opts);
    } catch {
      try {
        // Tolerate truncated zlib streams (missing adler32) by inflating the raw deflate body.
        return data.length > 2 ? inflateRawSync(data.subarray(2), opts) : null;
      } catch {
        return null;
      }
    }
  }
}

function decodePdfStringBytes(bytes: number[]): string {
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = '';
    for (let i = 2; i + 1 < bytes.length; i += 2) out += String.fromCharCode((bytes[i]! << 8) | bytes[i + 1]!);
    return out;
  }
  return String.fromCharCode(...bytes.slice(0, 65536));
}

type PdfToken =
  | { t: 'str'; v: string }
  | { t: 'num'; v: number }
  | { t: 'op'; v: string }
  | { t: 'arr'; v: PdfToken[] }
  | { t: 'other' };

/** Tokenizes a PDF content stream far enough to extract text-showing operators. */
function tokenizeContent(src: string): PdfToken[] {
  const out: PdfToken[] = [];
  const stack: PdfToken[][] = [out];
  const push = (tok: PdfToken): void => {
    stack[stack.length - 1]!.push(tok);
  };
  let i = 0;
  const n = src.length;
  let guard = 0;
  while (i < n) {
    if (++guard > 5_000_000) break;
    const c = src[i]!;
    if (c === '%') {
      while (i < n && src[i] !== '\n' && src[i] !== '\r') i++;
      continue;
    }
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === '(') {
      const bytes: number[] = [];
      let depth = 1;
      i++;
      while (i < n && depth > 0) {
        const ch = src[i]!;
        if (ch === '\\') {
          const nx = src[i + 1];
          i += 2;
          if (nx === undefined) break;
          if (nx === 'n') bytes.push(10);
          else if (nx === 'r') bytes.push(13);
          else if (nx === 't') bytes.push(9);
          else if (nx === 'b') bytes.push(8);
          else if (nx === 'f') bytes.push(12);
          else if (nx === '\r') {
            if (src[i] === '\n') i++;
          } else if (nx === '\n') {
            // line continuation
          } else if (/[0-7]/.test(nx)) {
            let oct = nx;
            while (oct.length < 3 && /[0-7]/.test(src[i] ?? '')) oct += src[i++];
            bytes.push(parseInt(oct, 8) & 0xff);
          } else bytes.push(nx.charCodeAt(0) & 0xff);
          continue;
        }
        if (ch === '(') depth++;
        else if (ch === ')') {
          depth--;
          if (depth === 0) {
            i++;
            break;
          }
        }
        bytes.push(ch.charCodeAt(0) & 0xff);
        i++;
      }
      push({ t: 'str', v: decodePdfStringBytes(bytes) });
      continue;
    }
    if (c === '<' && src[i + 1] === '<') {
      // Inline dictionary: skip to matching >> (shallow)
      let depth = 0;
      while (i < n) {
        if (src[i] === '<' && src[i + 1] === '<') {
          depth++;
          i += 2;
        } else if (src[i] === '>' && src[i + 1] === '>') {
          depth--;
          i += 2;
          if (depth <= 0) break;
        } else i++;
      }
      push({ t: 'other' });
      continue;
    }
    if (c === '<') {
      const end = src.indexOf('>', i + 1);
      const hex = src.slice(i + 1, end < 0 ? n : end).replace(/[^0-9A-Fa-f]/g, '');
      const padded = hex.length % 2 ? `${hex}0` : hex;
      const bytes: number[] = [];
      for (let k = 0; k + 1 < padded.length && bytes.length < 65536; k += 2) bytes.push(parseInt(padded.slice(k, k + 2), 16));
      push({ t: 'str', v: decodePdfStringBytes(bytes) });
      i = end < 0 ? n : end + 1;
      continue;
    }
    if (c === '[') {
      const arr: PdfToken[] = [];
      push({ t: 'arr', v: arr });
      stack.push(arr);
      i++;
      continue;
    }
    if (c === ']') {
      if (stack.length > 1) stack.pop();
      i++;
      continue;
    }
    if (c === '/') {
      i++;
      while (i < n && !/[\s/[\]()<>{}%]/.test(src[i]!)) i++;
      push({ t: 'other' });
      continue;
    }
    if (/[0-9+\-.]/.test(c)) {
      let j = i + 1;
      while (j < n && /[0-9.]/.test(src[j]!)) j++;
      push({ t: 'num', v: Number(src.slice(i, j)) || 0 });
      i = j;
      continue;
    }
    let j = i;
    while (j < n && !/[\s/[\]()<>{}%]/.test(src[j]!)) j++;
    if (j === i) {
      i++;
      continue;
    }
    const op = src.slice(i, j);
    if (op === 'BI') {
      // Inline image data: skip to EI
      const ei = src.indexOf('EI', j);
      i = ei < 0 ? n : ei + 2;
      continue;
    }
    push({ t: 'op', v: op });
    i = j;
  }
  return out;
}

function textFromContentStream(src: string): string {
  const tokens = tokenizeContent(src);
  let out = '';
  let operands: PdfToken[] = [];
  for (const tok of tokens) {
    if (tok.t !== 'op') {
      operands.push(tok);
      continue;
    }
    const op = tok.v;
    const lastStr = (): string => {
      for (let k = operands.length - 1; k >= 0; k--) {
        const o = operands[k]!;
        if (o.t === 'str') return o.v;
      }
      return '';
    };
    if (op === 'Tj') out += lastStr();
    else if (op === "'" || op === '"') out += `\n${lastStr()}`;
    else if (op === 'TJ') {
      const arr = operands.find((o) => o.t === 'arr');
      if (arr && arr.t === 'arr') {
        for (const el of arr.v) {
          if (el.t === 'str') out += el.v;
          else if (el.t === 'num' && el.v < -200) out += ' ';
        }
      }
    } else if (op === 'T*' || op === 'ET') out += '\n';
    else if (op === 'Td' || op === 'TD') {
      const nums = operands.filter((o) => o.t === 'num') as Array<{ t: 'num'; v: number }>;
      const ty = nums.length >= 2 ? nums[nums.length - 1]!.v : 0;
      out += ty !== 0 ? '\n' : ' ';
    } else if (op === 'Tm') out += '\n';
    operands = [];
    if (out.length > PDF_MAX_TEXT_CHARS) break;
  }
  return out;
}

function printableRatio(s: string): number {
  if (!s.length) return 0;
  let ok = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (c === 9 || c === 10 || c === 13 || (c >= 32 && c !== 127 && !(c >= 0x80 && c < 0xa0) && c !== 0xfffd)) ok++;
  }
  return ok / s.length;
}

/**
 * Extracts text from a PDF buffer. Returns `{ text: '', reason }` instead of throwing when
 * nothing can be extracted (encrypted, image-only, unsupported filters, CID fonts…).
 */
export function extractPdfText(pdf: Uint8Array): PdfExtractionResult {
  try {
    const buf = Buffer.from(pdf.buffer, pdf.byteOffset, pdf.byteLength);
    const latin = buf.toString('latin1');
    if (!latin.startsWith('%PDF-')) return { text: '', pages: 0, streams: 0, decodedStreams: 0, reason: 'not_a_pdf' };
    if (/\/Encrypt\s/.test(latin)) return { text: '', pages: 0, streams: 0, decodedStreams: 0, reason: 'encrypted_pdf' };
    const pages = (latin.match(/\/Type\s*\/Page(?![s\w])/g) ?? []).length;
    const streamRe = /(?<!end)stream\r?\n/g;
    let m: RegExpExecArray | null;
    let streams = 0;
    let decodedStreams = 0;
    const parts: string[] = [];
    let total = 0;
    while ((m = streamRe.exec(latin)) !== null) {
      if (++streams > PDF_MAX_STREAMS) break;
      const start = m.index + m[0].length;
      const dictStart = latin.lastIndexOf('<<', m.index);
      const objStart = latin.lastIndexOf(' obj', m.index);
      const dict = dictStart >= 0 && dictStart > objStart - 1 ? latin.slice(dictStart, m.index) : latin.slice(Math.max(0, m.index - 512), m.index);
      if (/\/Subtype\s*\/(?:Image|Form)|\/Type\s*\/(?:XObject|ObjStm|XRef|Metadata|EmbeddedFile)|\/Length1|\/FontFile/.test(dict)) {
        const endIdx = latin.indexOf('endstream', start);
        streamRe.lastIndex = endIdx < 0 ? latin.length : endIdx + 9;
        continue;
      }
      let end = -1;
      const lenMatch = /\/Length\s+(\d+)(?!\s+\d+\s+R)/.exec(dict);
      if (lenMatch) {
        const len = Number(lenMatch[1]);
        if (Number.isFinite(len) && start + len <= latin.length && latin.slice(start + len, start + len + 20).includes('endstream')) {
          end = start + len;
        }
      }
      if (end < 0) {
        end = latin.indexOf('endstream', start);
        if (end < 0) break;
      }
      streamRe.lastIndex = end;
      let data: Buffer | null = buf.subarray(start, end);
      const filters = /\/Filter\s*(\[[^\]]*\]|\/\w+)/.exec(dict)?.[1] ?? '';
      const filterNames = filters.match(/\/\w+/g) ?? [];
      for (const f of filterNames) {
        if (f === '/FlateDecode' || f === '/Fl') {
          data = data ? inflateBounded(data) : null;
        } else {
          data = null;
        }
        if (!data) break;
      }
      if (!data) continue;
      decodedStreams++;
      const content = data.toString('latin1');
      if (!/(?:Tj|TJ)\b|'\s*$/m.test(content)) continue;
      const text = textFromContentStream(content);
      if (text.trim()) {
        parts.push(text);
        total += text.length;
        if (total > PDF_MAX_TEXT_CHARS) break;
      }
    }
    const text = parts
      .join('\n')
      .split('\n')
      .map((l) => l.replace(/[ \t]+/g, ' ').trim())
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    if (!text) return { text: '', pages, streams, decodedStreams, reason: 'no_extractable_text' };
    if (printableRatio(text) < 0.85) return { text: '', pages, streams, decodedStreams, reason: 'unsupported_text_encoding' };
    return { text, pages, streams, decodedStreams };
  } catch {
    return { text: '', pages: 0, streams: 0, decodedStreams: 0, reason: 'pdf_parse_error' };
  }
}

// ---------------------------------------------------------------------------
// Source code chunking
// ---------------------------------------------------------------------------

export type SourceLanguage = 'typescript' | 'javascript' | 'python' | 'go' | 'rust';

export interface SourceChunk {
  symbol: string;
  kind: 'function' | 'class' | 'method' | 'type' | 'interface' | 'enum' | 'variable' | 'impl' | 'module' | 'block';
  startLine: number;
  endLine: number;
  text: string;
  /** Enclosing container (class / impl) header when the chunk is a method. */
  container?: string;
}

export function detectSourceLanguage(relPath: string): SourceLanguage | null {
  const m = /\.([A-Za-z0-9]+)$/.exec(relPath);
  const ext = m ? m[1]!.toLowerCase() : '';
  if (ext === 'ts' || ext === 'tsx' || ext === 'mts' || ext === 'cts') return 'typescript';
  if (ext === 'js' || ext === 'jsx' || ext === 'mjs' || ext === 'cjs') return 'javascript';
  if (ext === 'py') return 'python';
  if (ext === 'go') return 'go';
  if (ext === 'rs') return 'rust';
  return null;
}

/**
 * Computes the brace depth at the START of every line, skipping braces inside strings,
 * template literals, comments and (for JS/TS) regex literals.
 */
function braceDepthPerLine(src: string, lang: SourceLanguage): number[] {
  const depths: number[] = [0];
  let depth = 0;
  let i = 0;
  const n = src.length;
  type Mode = 'code' | 'line' | 'block' | 'str' | 'tpl' | 'regex' | 'rawstr';
  let mode: Mode = 'code';
  let quote = '';
  let rawHashes = 0;
  const tplStack: number[] = [];
  let lastSig = '';
  const regexPrecede = /[(,=:[!&|?{};+\-*%<>~^]$/;
  const kwRegexPrecede = /(?:^|[^\w$])(?:return|typeof|case|do|else|in|of|void|yield|await|delete|throw|new)$/;
  let recent = '';
  while (i < n) {
    const c = src[i]!;
    if (c === '\n') {
      if (mode === 'line') mode = 'code';
      if (mode === 'str' && lang !== 'rust') mode = 'code';
      depths.push(depth);
      i++;
      continue;
    }
    switch (mode) {
      case 'line':
        i++;
        continue;
      case 'block':
        if (c === '*' && src[i + 1] === '/') {
          mode = 'code';
          i += 2;
        } else i++;
        continue;
      case 'str':
        if (c === '\\') i += 2;
        else {
          if (c === quote) mode = 'code';
          i++;
        }
        continue;
      case 'rawstr':
        if (c === '"' && src.slice(i + 1, i + 1 + rawHashes) === '#'.repeat(rawHashes)) {
          mode = 'code';
          i += 1 + rawHashes;
        } else i++;
        continue;
      case 'regex':
        if (c === '\\') i += 2;
        else if (c === '[') {
          i++;
          while (i < n && src[i] !== ']' && src[i] !== '\n') i += src[i] === '\\' ? 2 : 1;
          i++;
        } else {
          if (c === '/') mode = 'code';
          i++;
        }
        continue;
      case 'tpl':
        if (c === '\\') i += 2;
        else if (c === '`') {
          mode = 'code';
          i++;
        } else if (c === '$' && src[i + 1] === '{') {
          tplStack.push(depth);
          depth++;
          mode = 'code';
          i += 2;
        } else i++;
        continue;
      default:
        break;
    }
    // code mode
    if (lang === 'python') {
      i++;
      continue;
    }
    if (c === '/' && src[i + 1] === '/') {
      mode = 'line';
      i += 2;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      mode = 'block';
      i += 2;
      continue;
    }
    if (lang === 'rust' && c === 'r' && /^r#*"/.test(src.slice(i, i + 12)) && !/[\w$]/.test(src[i - 1] ?? '')) {
      const mm = /^r(#*)"/.exec(src.slice(i, i + 12))!;
      rawHashes = mm[1]!.length;
      mode = 'rawstr';
      i += mm[0].length;
      continue;
    }
    if (c === '"' || (c === "'" && lang !== 'rust') || (c === '`' && lang === 'go')) {
      mode = 'str';
      quote = c;
      i++;
      continue;
    }
    if (c === "'" && lang === 'rust') {
      // char literal vs lifetime
      const m2 = /^'(?:\\.|[^\\'\n])'/.exec(src.slice(i, i + 12));
      if (m2) {
        i += m2[0].length;
        continue;
      }
      i++;
      continue;
    }
    if (c === '`' && (lang === 'typescript' || lang === 'javascript')) {
      mode = 'tpl';
      i++;
      continue;
    }
    if (c === '/' && (lang === 'typescript' || lang === 'javascript')) {
      if (lastSig === '' || regexPrecede.test(lastSig) || kwRegexPrecede.test(recent)) {
        mode = 'regex';
        i++;
        continue;
      }
    }
    if (c === '{') depth++;
    else if (c === '}') {
      if (tplStack.length && depth - 1 === tplStack[tplStack.length - 1]) {
        tplStack.pop();
        depth--;
        mode = 'tpl';
        i++;
        continue;
      }
      depth = Math.max(0, depth - 1);
    }
    if (!/\s/.test(c)) {
      lastSig = c;
      recent = (recent + c).slice(-12);
    } else {
      recent = (recent + ' ').slice(-12);
    }
    i++;
  }
  return depths;
}

interface DeclMatch {
  symbol: string;
  kind: SourceChunk['kind'];
}

function matchTopLevelDecl(line: string, lang: SourceLanguage): DeclMatch | null {
  const t = line.trimStart();
  if (lang === 'typescript' || lang === 'javascript') {
    let m = /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)?/.exec(t);
    if (m && /function/.test(m[0])) return { symbol: m[1] ?? 'default', kind: 'function' };
    m = /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(t);
    if (m) return { symbol: m[1]!, kind: 'class' };
    m = /^(?:export\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)/.exec(t);
    if (m) return { symbol: m[1]!, kind: 'interface' };
    m = /^(?:export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)/.exec(t);
    if (m) return { symbol: m[1]!, kind: 'type' };
    m = /^(?:export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/.exec(t);
    if (m) return { symbol: m[1]!, kind: 'enum' };
    m = /^(?:export\s+)?(?:declare\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)/.exec(t);
    if (m) return { symbol: m[1]!, kind: /=>|function/.test(t) ? 'function' : 'variable' };
    m = /^export\s+default\s+/.exec(t);
    if (m) return { symbol: 'default', kind: 'variable' };
    return null;
  }
  if (lang === 'go') {
    let m = /^func\s+\(\s*\w+\s+\*?([A-Za-z_]\w*)[^)]*\)\s*([A-Za-z_]\w*)/.exec(t);
    if (m) return { symbol: `${m[1]}.${m[2]}`, kind: 'method' };
    m = /^func\s+([A-Za-z_]\w*)/.exec(t);
    if (m) return { symbol: m[1]!, kind: 'function' };
    m = /^type\s+([A-Za-z_]\w*)\s+(struct|interface)?/.exec(t);
    if (m) return { symbol: m[1]!, kind: m[2] === 'interface' ? 'interface' : 'type' };
    m = /^(?:var|const)\s+(?:\(|([A-Za-z_]\w*))/.exec(t);
    if (m) return { symbol: m[1] ?? 'decls', kind: 'variable' };
    return null;
  }
  if (lang === 'rust') {
    const vis = '(?:pub(?:\\([^)]*\\))?\\s+)?';
    let m = new RegExp(`^${vis}(?:const\\s+)?(?:async\\s+)?(?:unsafe\\s+)?(?:extern\\s+"[^"]*"\\s+)?fn\\s+([A-Za-z_]\\w*)`).exec(t);
    if (m) return { symbol: m[1]!, kind: 'function' };
    m = new RegExp(`^${vis}(struct|enum|trait|union)\\s+([A-Za-z_]\\w*)`).exec(t);
    if (m) return { symbol: m[2]!, kind: m[1] === 'enum' ? 'enum' : m[1] === 'trait' ? 'interface' : 'type' };
    m = /^(?:unsafe\s+)?impl\b(?:\s*<[^>]*>)?\s*(.*?)\s*(?:\{|$)/.exec(t);
    if (m) return { symbol: (m[1] ?? 'impl').replace(/\s+/g, ' ').slice(0, 80) || 'impl', kind: 'impl' };
    m = new RegExp(`^${vis}mod\\s+([A-Za-z_]\\w*)\\s*\\{`).exec(t);
    if (m) return { symbol: m[1]!, kind: 'module' };
    m = /^macro_rules!\s*([A-Za-z_]\w*)/.exec(t);
    if (m) return { symbol: m[1]!, kind: 'function' };
    m = new RegExp(`^${vis}(?:static|const|type)\\s+(?:mut\\s+)?([A-Za-z_]\\w*)`).exec(t);
    if (m) return { symbol: m[1]!, kind: 'variable' };
    return null;
  }
  return null;
}

function matchMember(line: string, lang: SourceLanguage): string | null {
  const t = line.trim();
  if (lang === 'typescript' || lang === 'javascript') {
    if (/^(?:if|for|while|switch|catch|return|else|do|try)\b/.test(t)) return null;
    const m = /^(?:(?:public|private|protected|static|readonly|abstract|override|async|declare|get|set)\s+)*\*?\s*(#?[A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/.exec(t);
    if (m) return m[1]!;
    const p = /^(?:(?:public|private|protected|static|readonly)\s+)*(#?[A-Za-z_$][\w$]*)\s*[:=]\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>/.exec(t);
    return p ? p[1]! : null;
  }
  if (lang === 'rust') {
    const m = /^(?:pub(?:\([^)]*\))?\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_]\w*)/.exec(t);
    return m ? m[1]! : null;
  }
  return null;
}

function splitOversize(chunk: SourceChunk, maxChars: number): SourceChunk[] {
  if (chunk.text.length <= maxChars) return [chunk];
  const lines = chunk.text.split('\n');
  const parts: SourceChunk[] = [];
  let buf: string[] = [];
  let bufLen = 0;
  let start = chunk.startLine;
  const flush = (endLine: number): void => {
    if (!buf.length) return;
    parts.push({ ...chunk, text: buf.join('\n'), startLine: start, endLine });
    buf = [];
    bufLen = 0;
  };
  lines.forEach((line, idx) => {
    const ln = chunk.startLine + idx;
    const piece = line.length > maxChars ? line.slice(0, maxChars) : line;
    if (bufLen + piece.length + 1 > maxChars && buf.length) {
      flush(ln - 1);
      start = ln;
    }
    buf.push(piece);
    bufLen += piece.length + 1;
  });
  flush(chunk.endLine);
  return parts.map((p, i) => ({ ...p, symbol: `${chunk.symbol}#part${i + 1}of${parts.length}` }));
}

function attachLeadingComments(lines: string[], startIdx: number, floor: number, lang: SourceLanguage): number {
  let i = startIdx;
  while (i - 1 >= floor) {
    const prev = lines[i - 1]!.trim();
    const isComment =
      lang === 'python'
        ? prev.startsWith('#') || prev.startsWith('@')
        : prev.startsWith('//') || prev.startsWith('/*') || prev.startsWith('*') || prev.startsWith('#[') || prev.startsWith('@');
    if (!isComment) break;
    i--;
  }
  return i;
}

function chunkBraceLanguage(src: string, lang: SourceLanguage, maxChars: number): SourceChunk[] {
  const lines = src.split('\n');
  const depths = braceDepthPerLine(src, lang);
  const chunks: SourceChunk[] = [];
  const starts: Array<{ idx: number; decl: DeclMatch }> = [];
  for (let i = 0; i < lines.length; i++) {
    if ((depths[i] ?? 0) !== 0) continue;
    const decl = matchTopLevelDecl(lines[i]!, lang);
    if (decl && /^\S/.test(lines[i]!)) starts.push({ idx: i, decl });
  }
  for (let k = 0; k < starts.length; k++) {
    const { idx, decl } = starts[k]!;
    const floor = k > 0 ? starts[k - 1]!.idx + 1 : 0;
    const from = attachLeadingComments(lines, idx, floor, lang);
    // End: the last line before the next depth-0 declaration whose depth returns to 0.
    const hardEnd = k + 1 < starts.length ? attachLeadingComments(lines, starts[k + 1]!.idx, idx + 1, lang) - 1 : lines.length - 1;
    let end = Math.max(idx, hardEnd);
    let opened = false;
    for (let j = idx; j <= hardEnd; j++) {
      const nextDepth = depths[j + 1] ?? 0;
      if (nextDepth > 0) opened = true;
      if (opened && nextDepth === 0) {
        end = j;
        break;
      }
      if (!opened && (/;\s*$/.test(lines[j]!) || (lines[j]!.includes('{') && lines[j]!.includes('}')))) {
        end = j;
        break;
      }
    }
    while (end > idx && lines[end]!.trim() === '') end--;
    const text = lines.slice(from, end + 1).join('\n');
    const base: SourceChunk = { symbol: decl.symbol, kind: decl.kind, startLine: from + 1, endLine: end + 1, text };
    if (text.length > maxChars && (decl.kind === 'class' || decl.kind === 'impl')) {
      chunks.push(...splitContainer(lines, depths, from, idx, end, decl, lang, maxChars));
    } else {
      chunks.push(...splitOversize(base, maxChars));
    }
  }
  return chunks;
}

function splitContainer(
  lines: string[],
  depths: number[],
  from: number,
  declIdx: number,
  end: number,
  decl: DeclMatch,
  lang: SourceLanguage,
  maxChars: number,
): SourceChunk[] {
  const header = lines[declIdx]!.trim().replace(/\{\s*$/, '').trim();
  const memberStarts: Array<{ idx: number; name: string }> = [];
  for (let i = declIdx + 1; i < end; i++) {
    if ((depths[i] ?? 0) !== 1) continue;
    const name = matchMember(lines[i]!, lang);
    if (name) memberStarts.push({ idx: i, name });
  }
  if (memberStarts.length === 0) {
    return splitOversize({ symbol: decl.symbol, kind: decl.kind, startLine: from + 1, endLine: end + 1, text: lines.slice(from, end + 1).join('\n') }, maxChars);
  }
  const out: SourceChunk[] = [];
  const firstFrom = attachLeadingComments(lines, memberStarts[0]!.idx, declIdx + 1, lang);
  const headText = lines.slice(from, firstFrom).join('\n');
  if (headText.trim()) {
    out.push(...splitOversize({ symbol: decl.symbol, kind: decl.kind, startLine: from + 1, endLine: firstFrom, text: `${headText}\n  // …members follow…\n}` }, maxChars));
  }
  for (let k = 0; k < memberStarts.length; k++) {
    const { idx, name } = memberStarts[k]!;
    const mFrom = attachLeadingComments(lines, idx, k > 0 ? memberStarts[k - 1]!.idx + 1 : declIdx + 1, lang);
    let mEnd = k + 1 < memberStarts.length ? attachLeadingComments(lines, memberStarts[k + 1]!.idx, idx + 1, lang) - 1 : end - 1;
    while (mEnd > idx && lines[mEnd]!.trim() === '') mEnd--;
    out.push(
      ...splitOversize(
        {
          symbol: `${decl.symbol.split(/[\s<]/)[0]}.${name}`,
          kind: 'method',
          startLine: mFrom + 1,
          endLine: mEnd + 1,
          text: lines.slice(mFrom, mEnd + 1).join('\n'),
          container: header,
        },
        maxChars,
      ),
    );
  }
  return out;
}

function chunkPython(src: string, maxChars: number): SourceChunk[] {
  const lines = src.split('\n');
  // Mark lines that are inside triple-quoted strings so they never act as boundaries.
  const inString: boolean[] = new Array(lines.length).fill(false);
  let open: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    inString[i] = open !== null;
    const line = lines[i]!;
    const re = /(?:[rRbBuUfF]{0,2})("""|''')|#|(["'])(?:\\.|(?!\2).)*\2/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
      if (open) {
        if (m[1] === open) open = null;
        continue;
      }
      if (m[0] === '#') break;
      if (m[1]) {
        const rest = line.slice(m.index + m[0].length);
        const closeIdx = rest.indexOf(m[1]);
        if (closeIdx >= 0) {
          re.lastIndex = m.index + m[0].length + closeIdx + 3;
        } else {
          open = m[1];
        }
      }
    }
  }
  const indentOf = (l: string): number => (/^[ \t]*/.exec(l)?.[0] ?? '').replace(/\t/g, '    ').length;
  const declRe = /^(\s*)(?:async\s+)?(def|class)\s+([A-Za-z_]\w*)/;
  const starts: Array<{ idx: number; kind: 'def' | 'class'; name: string }> = [];
  for (let i = 0; i < lines.length; i++) {
    if (inString[i]) continue;
    const m = declRe.exec(lines[i]!);
    if (m && m[1] === '') starts.push({ idx: i, kind: m[2] as 'def' | 'class', name: m[3]! });
  }
  const blockEnd = (idx: number, baseIndent: number, limit: number): number => {
    let end = idx;
    for (let j = idx + 1; j <= limit; j++) {
      const l = lines[j]!;
      if (inString[j]) {
        end = j;
        continue;
      }
      if (l.trim() === '') continue;
      if (indentOf(l) <= baseIndent && !l.trim().startsWith('#') && !/^[)\]}]/.test(l.trim())) break;
      end = j;
    }
    return end;
  };
  const chunks: SourceChunk[] = [];
  for (let k = 0; k < starts.length; k++) {
    const s = starts[k]!;
    const floor = k > 0 ? starts[k - 1]!.idx + 1 : 0;
    const from = attachLeadingComments(lines, s.idx, floor, 'python');
    const limit = k + 1 < starts.length ? starts[k + 1]!.idx - 1 : lines.length - 1;
    const end = blockEnd(s.idx, 0, limit);
    const text = lines.slice(from, end + 1).join('\n');
    if (s.kind === 'class' && text.length > maxChars) {
      const methodStarts: Array<{ idx: number; name: string }> = [];
      let memberIndent = -1;
      for (let i = s.idx + 1; i <= end; i++) {
        if (inString[i]) continue;
        const m = declRe.exec(lines[i]!);
        if (!m) continue;
        const ind = indentOf(lines[i]!);
        if (memberIndent < 0 && ind > 0) memberIndent = ind;
        if (ind === memberIndent) methodStarts.push({ idx: i, name: m[3]! });
      }
      if (methodStarts.length === 0) {
        chunks.push(...splitOversize({ symbol: s.name, kind: 'class', startLine: from + 1, endLine: end + 1, text }, maxChars));
        continue;
      }
      const header = lines[s.idx]!.trim();
      const headEnd = attachLeadingComments(lines, methodStarts[0]!.idx, s.idx + 1, 'python');
      chunks.push(...splitOversize({ symbol: s.name, kind: 'class', startLine: from + 1, endLine: headEnd, text: lines.slice(from, headEnd).join('\n') }, maxChars));
      for (let q = 0; q < methodStarts.length; q++) {
        const ms = methodStarts[q]!;
        const mFrom = attachLeadingComments(lines, ms.idx, q > 0 ? methodStarts[q - 1]!.idx + 1 : s.idx + 1, 'python');
        const mLimit = q + 1 < methodStarts.length ? methodStarts[q + 1]!.idx - 1 : end;
        const mEnd = blockEnd(ms.idx, memberIndent, mLimit);
        chunks.push(
          ...splitOversize(
            { symbol: `${s.name}.${ms.name}`, kind: 'method', startLine: mFrom + 1, endLine: mEnd + 1, text: lines.slice(mFrom, mEnd + 1).join('\n'), container: header },
            maxChars,
          ),
        );
      }
      continue;
    }
    chunks.push(...splitOversize({ symbol: s.name, kind: s.kind === 'class' ? 'class' : 'function', startLine: from + 1, endLine: end + 1, text }, maxChars));
  }
  return chunks;
}

/**
 * Splits a source file into symbol-level chunks. Files without recognizable top-level
 * declarations fall back to a single capped `module` chunk (split into parts if needed).
 */
export function chunkSourceCode(
  source: string,
  lang: SourceLanguage,
  opts: { maxChunkChars?: number } = {},
): SourceChunk[] {
  const maxChars = Math.max(200, opts.maxChunkChars ?? 6000);
  const src = String(source).replace(/\r\n?/g, '\n');
  let chunks: SourceChunk[];
  try {
    chunks = lang === 'python' ? chunkPython(src, maxChars) : chunkBraceLanguage(src, lang, maxChars);
  } catch {
    chunks = [];
  }
  chunks = chunks.filter((c) => c.text.trim().length > 0);
  if (chunks.length === 0 && src.trim()) {
    const lines = src.split('\n');
    return splitOversize({ symbol: 'module', kind: 'module', startLine: 1, endLine: lines.length, text: src.trim() }, maxChars);
  }
  return chunks;
}

// ---------------------------------------------------------------------------
// Import neighborhoods
// ---------------------------------------------------------------------------

/** Extracts import specifiers (relative and package) from a source file. */
export function extractImportSpecifiers(source: string, lang: SourceLanguage): string[] {
  const out = new Set<string>();
  const src = String(source);
  if (lang === 'typescript' || lang === 'javascript') {
    const re = /(?:^|[^\w$.])(?:import|export)\s+(?:type\s+)?(?:[\w$*{}\s,]+\s+from\s+)?['"]([^'"\n]+)['"]|(?:require|import)\s*\(\s*['"]([^'"\n]+)['"]\s*\)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src)) !== null) out.add((m[1] ?? m[2])!);
  } else if (lang === 'python') {
    const re = /^\s*from\s+(\.+[\w.]*|[\w.]+)\s+import\s+([\w*, ()]+)|^\s*import\s+([\w., ]+)/gm;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src)) !== null) {
      if (m[1]) out.add(m[1]);
      else if (m[3]) for (const part of m[3].split(',')) out.add(part.trim().split(/\s+as\s+/)[0]!);
    }
  } else if (lang === 'go') {
    const block = /import\s*\(([\s\S]*?)\)/g;
    let m: RegExpExecArray | null;
    while ((m = block.exec(src)) !== null) for (const q of m[1]!.matchAll(/"([^"\n]+)"/g)) out.add(q[1]!);
    for (const q of src.matchAll(/^import\s+(?:\w+\s+)?"([^"\n]+)"/gm)) out.add(q[1]!);
  } else if (lang === 'rust') {
    for (const q of src.matchAll(/^\s*(?:pub\s+)?mod\s+([A-Za-z_]\w*)\s*;/gm)) out.add(`mod:${q[1]}`);
    for (const q of src.matchAll(/^\s*(?:pub\s+)?use\s+((?:crate|self|super)(?:::\w+)+)/gm)) out.add(q[1]!);
  }
  return [...out].filter((s) => s.length > 0 && s.length < 300);
}

function posixDirname(p: string): string {
  const i = p.lastIndexOf('/');
  return i < 0 ? '' : p.slice(0, i);
}

function posixNormalize(p: string): string | null {
  const parts: string[] = [];
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(seg);
  }
  return parts.join('/');
}

/**
 * Resolves an import specifier from `fromRel` to a workspace-relative file in `known`
 * (the set of collected workspace files). Returns null for packages / unresolved / escaping paths.
 */
export function resolveRelativeImport(
  fromRel: string,
  spec: string,
  lang: SourceLanguage,
  known: ReadonlySet<string>,
): string | null {
  const dir = posixDirname(fromRel);
  const tryCandidates = (base: string, exts: string[]): string | null => {
    for (const ext of exts) {
      const cand = posixNormalize(`${base}${ext}`);
      if (cand && known.has(cand)) return cand;
    }
    return null;
  };
  if (lang === 'typescript' || lang === 'javascript') {
    if (!spec.startsWith('.')) return null;
    const joined = posixNormalize(dir ? `${dir}/${spec}` : spec);
    if (joined === null) return null;
    const stripped = joined.replace(/\.(?:m|c)?js$/, '');
    return tryCandidates(joined, [''])
      ?? tryCandidates(stripped, ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '/index.ts', '/index.tsx', '/index.js', '/index.mjs']);
  }
  if (lang === 'python') {
    if (spec.startsWith('.')) {
      const dots = /^\.+/.exec(spec)![0].length;
      let base = dir;
      for (let k = 1; k < dots; k++) base = posixDirname(base);
      const rest = spec.slice(dots).replace(/\./g, '/');
      const joined = rest ? (base ? `${base}/${rest}` : rest) : base;
      return tryCandidates(joined, ['.py', '/__init__.py']);
    }
    const asPath = spec.replace(/\./g, '/');
    return tryCandidates(dir ? `${dir}/${asPath}` : asPath, ['.py', '/__init__.py']) ?? tryCandidates(asPath, ['.py', '/__init__.py']);
  }
  if (lang === 'rust') {
    if (spec.startsWith('mod:')) {
      const name = spec.slice(4);
      const fileBase = fromRel.replace(/\.rs$/, '');
      const modDir = /(?:^|\/)(?:mod|lib|main)\.rs$/.test(fromRel) ? dir : fileBase;
      return tryCandidates(modDir ? `${modDir}/${name}` : name, ['.rs', '/mod.rs']);
    }
    if (spec.startsWith('crate::')) {
      const segs = spec.slice(7).split('::');
      for (let k = segs.length; k > 0; k--) {
        const hit = tryCandidates(`src/${segs.slice(0, k).join('/')}`, ['.rs', '/mod.rs']);
        if (hit) return hit;
      }
    }
    return null;
  }
  if (lang === 'go') {
    // Go imports are module paths; resolve the trailing package dir if it exists in the workspace.
    const tail = spec.split('/').slice(-2).join('/');
    for (const k of known) if (k.endsWith('.go') && posixDirname(k).endsWith(tail)) return k;
    return null;
  }
  return null;
}
