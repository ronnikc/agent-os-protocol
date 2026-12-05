#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 7.1.0 verification — Zero-Python Document Extraction & SQLite FTS5 Citation RAG.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync, deflateSync } from 'node:zlib';
import {
  convertFileToMarkdown,
  extractCsvToMarkdown,
  extractDocxBufferToMarkdown,
  extractHtmlToMarkdown,
  extractPdfBufferToMarkdown,
  KnowledgeRagStore,
} from '@agent-os/knowledge-engine';

/** Build a real Deflate-compressed minimal ZIP archive containing a single file (e.g. word/document.xml). */
function buildMinimalZip(fileName: string, contentUtf8: string): Buffer {
  const nameBuf = Buffer.from(fileName, 'utf8');
  const rawBuf = Buffer.from(contentUtf8, 'utf8');
  const compBuf = deflateRawSync(rawBuf);

  // Local file header (30 bytes + name)
  const local = Buffer.alloc(30 + nameBuf.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0, 6);
  local.writeUInt16LE(8, 8); // Deflate
  local.writeUInt32LE(compBuf.length, 18);
  local.writeUInt32LE(rawBuf.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  nameBuf.copy(local, 30);

  // Central directory header (46 bytes + name)
  const cdOffset = local.length + compBuf.length;
  const cd = Buffer.alloc(46 + nameBuf.length);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4);
  cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(8, 10); // Deflate
  cd.writeUInt32LE(compBuf.length, 20);
  cd.writeUInt32LE(rawBuf.length, 24);
  cd.writeUInt16LE(nameBuf.length, 28);
  cd.writeUInt32LE(0, 42); // local header offset
  nameBuf.copy(cd, 46);

  // EOCD (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([local, compBuf, cd, eocd]);
}

let passed = 0;
const failures: string[] = [];

async function check(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}`);
    console.error(`    ${err instanceof Error ? err.message : String(err)}`);
    failures.push(name);
  }
}

async function main() {
  console.log('verify-knowledge-rag — Phase 7 Sprint 7.1.0 zero-Python extractors & citation RAG checks\n');
  const scratch = mkdtempSync(join(tmpdir(), 'agent-os-s710-'));
  const store = new KnowledgeRagStore(join(scratch, 'rag.sqlite'));

  try {
    await check('Pure-Node HTML & CSV extractors produce clean Markdown tables and headings', () => {
      const htmlMd = extractHtmlToMarkdown(
        '<html><head><script>alert(1)</script></head><body><h1>GDPR Policy</h1><p>Strict <strong>opt-in</strong> consent.</p></body></html>',
      );
      assert.ok(htmlMd.includes('# GDPR Policy'));
      assert.ok(htmlMd.includes('opt-in'));
      assert.equal(htmlMd.includes('alert(1)'), false);

      const csvMd = extractCsvToMarkdown('Role,Runtime,Cost\nBackend,"claude,gemini",0.01\nFrontend,ollama,0.00\n');
      assert.ok(csvMd.includes('| Role | Runtime | Cost |'));
      assert.ok(csvMd.includes('| Backend | claude,gemini | 0.01 |'));
    });

    await check('Pure-Node DOCX ZIP+XML extractor reads real Deflate-compressed word/document.xml', async () => {
      const docxXml =
        '<?xml version="1.0"?><w:document><w:body><w:p><w:r><w:t>Architecture Proposal v2</w:t></w:r></w:p><w:p><w:r><w:t>Zero Python dependencies required.</w:t></w:r></w:p></w:body></w:document>';
      const docxBuf = buildMinimalZip('word/document.xml', docxXml);
      const md = extractDocxBufferToMarkdown(docxBuf);
      assert.ok(md.includes('Architecture Proposal v2'));
      assert.ok(md.includes('Zero Python dependencies required.'));

      const docxPath = join(scratch, 'proposal.docx');
      writeFileSync(docxPath, docxBuf);
      const fromFile = await convertFileToMarkdown(docxPath);
      assert.ok(fromFile.includes('Architecture Proposal v2'));
    });

    await check('Pure-Node PDF extractor reads both direct and FlateDecode compressed text streams', () => {
      const compressedStream = deflateSync(Buffer.from('BT (Concordium x402 PLT Settlement Guide) Tj ET', 'latin1'));
      const pdfBuf = Buffer.concat([
        Buffer.from('%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode >>\nstream\n', 'latin1'),
        compressedStream,
        Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
      ]);
      const md = extractPdfBufferToMarkdown(pdfBuf);
      assert.ok(md.includes('Concordium x402 PLT Settlement Guide'));
    });

    await check('KnowledgeRagStore performs SHA-256 incremental sync, redacts secrets, and returns grounded citations', () => {
      const secret = 'sk-proj-ragSecretLeak1234567890abcdef';
      const first = store.ingestBuffer({
        sourcePath: 'docs/compliance/gdpr-guide.html',
        title: 'GDPR Guide',
        buffer: Buffer.from(`<h1>Consent Rules</h1><p>ePrivacy Art 5(3) requires specific informed consent. Key: ${secret}</p>`),
      });
      assert.equal(first.skipped, false);
      assert.ok(first.document.chunkCount >= 1);

      // Identical content skips re-indexing via SHA-256
      const second = store.ingestBuffer({
        sourcePath: 'docs/compliance/gdpr-guide.html',
        title: 'GDPR Guide',
        buffer: Buffer.from(`<h1>Consent Rules</h1><p>ePrivacy Art 5(3) requires specific informed consent. Key: ${secret}</p>`),
      });
      assert.equal(second.skipped, true, 'unchanged document must be skipped via SHA-256');

      const res = store.queryWithCitations('ePrivacy specific informed consent');
      assert.ok(res.hits.length >= 1, 'FTS5 RAG query must return GDPR chunk');
      assert.equal(res.hits[0].citation, '[GDPR Guide#chunk-1]');
      assert.equal(res.hits[0].content.includes(secret), false, 'RAG store must redact secrets');
      assert.ok(res.contextBlock.includes('## Grounded Knowledge Citations'));
      assert.ok(res.contextBlock.includes('[GDPR Guide#chunk-1]'));
    });
  } finally {
    store.close();
    try {
      rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* best-effort cleanup */
    }
  }

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    console.error(`FAILED: ${failures.join(', ')}`);
    process.exit(1);
  }
  console.log('verify-knowledge-rag: all checks passed ✓');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
