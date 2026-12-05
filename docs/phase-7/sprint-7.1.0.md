<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 7.1.0 — Zero-Python Document Extraction & SQLite Citation RAG (`AO-7B`)

## Goal
Make Knowledge Engine document ingestion work 100% natively in pure Node.js across Windows, macOS, and Linux (zero Python required) and add an incremental SQLite FTS5 RAG index with grounded `[source#chunk]` citations.

## Deliverables
1. `packages/knowledge-engine/src/extractors.ts`:
   - Pure-Node extractors for `.md`/`.txt`, `.html`/`.htm`, `.csv`/`.tsv`, `.json`/`.yaml`, `.docx` (ZIP + `zlib.inflateRawSync` XML extraction with strict 25 MB zip-bomb cap), and `.pdf` (pure-Node text-object & FlateDecode stream extraction).
   - Update `packages/knowledge-engine/src/converter.ts` to use pure-Node extractors natively (keeping optional Python `markitdown` override when installed).
2. `packages/knowledge-engine/src/rag-store.ts`:
   - `KnowledgeRagStore` (`node:sqlite` WAL + FTS5 BM25) with SHA-256 incremental sync (`ingestDocument`, `ingestDirectory`, `removeDocument`, `queryWithCitations`, `listDocuments`).
3. Wire `/api/kb/v2/{documents,ingest,query}` into `agent-os-panel-server.ts` and add `npm run verify-knowledge-rag` (wired into `verify-all`).
