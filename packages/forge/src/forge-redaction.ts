// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Forge redaction layer (`@agent-os/forge`, Phase 37 — Sprint 37.2.0 / AO-37B).
 *
 * Applied on top of the shared `redactSensitiveText` guardrail (protocol-core is not
 * changed) to every text field that enters a Forge dataset or notebook. Adds coverage for
 * secrets that commonly survive in repository files:
 * - JSON / YAML / code assignments of secret-named keys anywhere in a line
 *   (`"password": "..."`, `const DB_PASSWORD = "..."`, `api_key: ...`, `KEY=value`)
 * - URL credentials (`postgres://admin:S3cret@db`), Google `AIza…` keys, JWTs,
 *   PEM private-key bodies without their header, OpenSSH key bodies, and tokens that
 *   protocol-core misses at line boundaries.
 */

import { redactSensitiveText } from '@agent-os-protocol/protocol-core';

export interface ForgeRedactionResult {
  text: string;
  redacted: boolean;
  categories: string[];
}

const SECRET_KEY_WORD =
  '(?:pass(?:word|wd|phrase)?|pwd|secret|token|api[_.-]?key|apikey|access[_.-]?key|private[_.-]?key|client[_.-]?secret|auth[_.-]?key|credentials?|session[_.-]?key|signing[_.-]?key|encryption[_.-]?key|conn(?:ection)?[_.-]?string)';

/** Unquoted values that are clearly code / types, not secrets. */
const NON_SECRET_BARE_VALUES = new Set([
  'string', 'number', 'boolean', 'undefined', 'null', 'true', 'false', 'none', 'nil', 'any', 'unknown',
  'object', 'optional', 'required', 'readonly', 'private', 'public', 'secret', 'password', 'token',
  'redacted', 'process', 'env', 'void', 'never', 'str', 'bytes', 'int', 'float', 'bool',
]);

interface ForgeRule {
  category: string;
  pattern: RegExp;
  replace: (match: string, ...groups: string[]) => string;
}

function isAlreadyRedacted(v: string): boolean {
  return v.includes('[REDACTED');
}

function looksLikeBareSecret(value: string): boolean {
  if (value.length < 8) return false;
  if (isAlreadyRedacted(value)) return false;
  if (NON_SECRET_BARE_VALUES.has(value.toLowerCase())) return false;
  // Member access / calls / types / env lookups are code, not literal secrets.
  if (/^[A-Za-z_$][\w$]*(?:\.[\w$]+)+$/.test(value)) return false;
  if (/^(?:process\.env|os\.environ|env\.|\$\{|\$[A-Z_]|%[A-Z_]+%)/.test(value)) return false;
  if (/^[A-Za-z_$][\w$]*(?:<.*>|\[\])$/.test(value)) return false;
  return true;
}

const FORGE_RULES: ForgeRule[] = [
  {
    // Any URL userinfo with a password: scheme://user:pass@host
    category: 'url_credentials',
    pattern: /\b([a-z][a-z0-9+.-]{1,20}:\/\/)([^\s:/?#@'"`<>]{1,256}):([^\s/?#@'"`<>]{1,256})@/gi,
    replace: (_m, scheme) => `${scheme}[REDACTED:userinfo]@`,
  },
  {
    // Token-like userinfo without a password: https://ghp_xxx@github.com
    category: 'url_credentials',
    pattern: /\b((?:https?|git|ssh|ftp)s?:\/\/)([A-Za-z0-9_\-.~%]{16,256})@/gi,
    replace: (_m, scheme) => `${scheme}[REDACTED:userinfo]@`,
  },
  {
    category: 'google_api_key',
    pattern: /\bAIza[0-9A-Za-z_-]{30,40}/g,
    replace: () => '[REDACTED:google_api_key]',
  },
  {
    category: 'jwt',
    pattern: /\beyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}/g,
    replace: () => '[REDACTED:jwt]',
  },
  {
    category: 'private_key',
    pattern: /-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: () => '[REDACTED:private_key]',
  },
  {
    // DER (PKCS#1/#8/SEC1) private-key bodies without the PEM header.
    category: 'private_key_body',
    pattern: /\bMII[A-Za-z0-9+/]{40,}(?:[\r\n]+[A-Za-z0-9+/]{16,})*={0,2}/g,
    replace: () => '[REDACTED:private_key_body]',
  },
  {
    category: 'private_key_body',
    pattern: /\bb3BlbnNzaC1rZXktdjE[A-Za-z0-9+/]{20,}(?:[\r\n]+[A-Za-z0-9+/]{16,})*={0,2}/g,
    replace: () => '[REDACTED:private_key_body]',
  },
  {
    category: 'api_key',
    pattern: /(?<![A-Za-z0-9])sk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{20,}/g,
    replace: () => '[REDACTED:api_key]',
  },
  {
    category: 'github_token',
    pattern: /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{22,})/g,
    replace: () => '[REDACTED:github_token]',
  },
  {
    category: 'slack_token',
    pattern: /(?<![A-Za-z0-9])xox[baprs]-[A-Za-z0-9-]{10,}/g,
    replace: () => '[REDACTED:slack_token]',
  },
  {
    // Quoted secret-named keys: "password": "x", 'apiKey': 'x', password = "x", DB_PASSWORD="x"
    category: 'secret_assignment',
    pattern: new RegExp(
      `((?:["'\`])?[A-Za-z0-9_.-]*${SECRET_KEY_WORD}(?:[_.-][A-Za-z0-9_.-]*)?(?:["'\`])?\\s*(?::=|=>|[:=])\\s*)(["'\`])((?:\\\\.|(?!\\2)[^\\\\\\r\\n]){4,})\\2`,
      'gi',
    ),
    replace: (m, prefix, quote, value) =>
      isAlreadyRedacted(value!) ? m : `${prefix}${quote}[REDACTED:secret]${quote}`,
  },
  {
    // Bare (unquoted) secret-named assignments anywhere in a line: api_key: abc, TOKEN=abc
    category: 'secret_assignment',
    pattern: new RegExp(
      `((?:^|[^A-Za-z0-9_])[A-Za-z0-9_.-]*${SECRET_KEY_WORD}(?:[_.-][A-Za-z0-9_.-]*)?\\s*(?::=|[:=])[ \\t]*)([^\\s'"\`,;(){}\\[\\]<>]{8,})(?=$|[\\s'"\`,;){}\\[\\]<>])`,
      'gim',
    ),
    replace: (m, prefix, value) => (looksLikeBareSecret(value!) ? `${prefix}[REDACTED:secret]` : m),
  },
];

/**
 * Forge redaction: protocol-core `redactSensitiveText` followed by the Forge rules.
 * Idempotent (already-redacted markers are left alone).
 */
export function forgeRedactText(input: string): ForgeRedactionResult {
  if (typeof input !== 'string' || input.length === 0) {
    return { text: typeof input === 'string' ? input : '', redacted: false, categories: [] };
  }
  const base = redactSensitiveText(input);
  let text = base.text;
  const categories = new Set<string>(base.categories);
  for (const rule of FORGE_RULES) {
    rule.pattern.lastIndex = 0;
    const before = text;
    text = text.replace(rule.pattern, rule.replace as (substring: string, ...args: unknown[]) => string);
    if (text !== before) categories.add(rule.category);
  }
  return { text, redacted: categories.size > 0, categories: [...categories].sort() };
}

/** Returns the secret categories detected in `input` (empty when clean). */
export function detectForgeSecrets(input: string): string[] {
  return forgeRedactText(input).categories;
}
