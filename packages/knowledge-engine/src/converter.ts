// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { extractDocumentToMarkdown } from './extractors.js';
import { sanitizeMarkdown } from './sanitizers.js';

const execFileAsync = promisify(execFile);
const CONVERSION_TIMEOUT_MS = 30 * 1000;

/**
 * Convert a document file (`.docx`, `.pdf`, `.html`, `.csv`, `.tsv`, `.json`, `.yaml`, `.md`, `.txt`)
 * to clean Markdown natively in pure Node.js (zero Python dependency).
 * Optionally uses Python `markitdown` when `AGENT_OS_USE_MARKITDOWN=1` is set and available.
 */
export async function convertFileToMarkdown(filePath: string): Promise<string> {
  if (process.env.AGENT_OS_USE_MARKITDOWN === '1') {
    try {
      const { stdout } = await execFileAsync('python', ['-m', 'markitdown', filePath], {
        timeout: CONVERSION_TIMEOUT_MS,
      });
      if (stdout && stdout.trim().length > 0) {
        return sanitizeMarkdown(stdout);
      }
    } catch {
      /* fall through cleanly to pure-Node extractor */
    }
  }
  return extractDocumentToMarkdown(filePath);
}
