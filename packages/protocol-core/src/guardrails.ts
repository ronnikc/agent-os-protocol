// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Pre-delivery guardrails shared across the lobby coordinator, local panel server,
 * chat relays, and runtime adapters. Enforces bounded payload sizes and redacts
 * credentials / PII before messages or logs are persisted or fanned out.
 */

export const MAX_LOBBY_MESSAGE_CHARS = 32_768;
export const MAX_WS_PAYLOAD_BYTES = 2 * 1024 * 1024;
export const MAX_PANEL_BODY_BYTES = 1 * 1024 * 1024;
export const MAX_PANEL_UPLOAD_BYTES = 25 * 1024 * 1024;
export const MAX_CLIENT_ATTACHMENT_BYTES = 18 * 1024 * 1024;

export interface RedactionResult {
  text: string;
  redacted: boolean;
  categories: string[];
}

export type MessageValidationResult =
  | { ok: true; content: string; redacted: boolean; categories: string[] }
  | { ok: false; error: string };

interface SecretRule {
  category: string;
  pattern: RegExp;
  replace: string | ((match: string, ...args: string[]) => string);
}

function passesLuhn(digits: string): boolean {
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return false;
    if (shouldDouble) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

const REDACTION_RULES: SecretRule[] = [
  {
    category: 'private_key',
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: '[REDACTED:private_key]',
  },
  {
    category: 'private_key_header',
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: '[REDACTED:private_key]',
  },
  {
    category: 'aws_access_key',
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replace: '[REDACTED:aws_key]',
  },
  {
    category: 'api_key',
    pattern: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b/g,
    replace: '[REDACTED:api_key]',
  },
  {
    // Stripe-style secret / restricted keys (publishable `pk_` keys are not secrets).
    category: 'api_key',
    pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
    replace: '[REDACTED:api_key]',
  },
  {
    category: 'npm_token',
    pattern: /\bnpm_[A-Za-z0-9]{36}\b/g,
    replace: '[REDACTED:npm_token]',
  },
  {
    category: 'xai_api_key',
    // Same detector as SANDBOX_SECRET_ENV_VALUE_PATTERNS / byok.ts / os_sandbox.rs (xai- + >= 20 alnum,
    // alphanumeric-only boundary so `FOO_xai-…` is caught); redaction then consumes the whole token.
    pattern: /(?<![A-Za-z0-9])xai-[A-Za-z0-9]{20}[A-Za-z0-9_-]*/g,
    replace: '[REDACTED:xai_api_key]',
  },
  {
    category: 'operator_token',
    pattern: /\baosop_[0-9A-Fa-f]{24,}\b/g,
    replace: '[REDACTED:operator_token]',
  },
  {
    category: 'google_api_key',
    pattern: /\bAIza[0-9A-Za-z_-]{30,}/g,
    replace: '[REDACTED:google_api_key]',
  },
  {
    // Compact JWS/JWT: base64url JSON header `eyJ…` + JSON payload `eyJ…` + signature.
    category: 'jwt',
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
    replace: '[REDACTED:jwt]',
  },
  {
    // Password embedded in URL userinfo: scheme://user:password@host
    category: 'url_credentials',
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:)(?!\[REDACTED:)([^\s@/]+)@/gi,
    replace: (_m, prefix) => `${prefix}[REDACTED:password]@`,
  },
  {
    category: 'basic_auth',
    pattern: /(\bAuthorization["']?\s*[:=]\s*["']?Basic\s+)(?!\[REDACTED:)[A-Za-z0-9+/]{4,}={0,2}/gi,
    replace: (_m, prefix) => `${prefix}[REDACTED:token]`,
  },
  {
    // Bare `Basic <base64>` credential (must look like base64: contains a digit, `+`, `/` or `=`).
    category: 'basic_auth',
    pattern: /\bBasic\s+(?=[A-Za-z0-9+/]*[0-9+/=])[A-Za-z0-9+/]{12,}={0,2}/g,
    replace: 'Basic [REDACTED:token]',
  },
  {
    // JSON string values under secret-bearing keys: "apiKey": "…", "password": "…"
    category: 'json_secret',
    pattern: /("(?:api[_-]?key|apikey|x-api-key|password|passwd|secret|client[_-]?secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|private[_-]?key|session[_-]?token)"\s*:\s*")(?!\[REDACTED:)([^"\\]{4,})"/gi,
    replace: (_m, prefix) => `${prefix}[REDACTED:secret]"`,
  },
  {
    // .netrc credentials: `machine host login user password secret` (inline or line-oriented).
    category: 'netrc_password',
    pattern: /(\bmachine\s+\S+(?:\s+login\s+\S+)?\s+password\s+)(?!\[REDACTED:)(\S+)/gi,
    replace: (_m, prefix) => `${prefix}[REDACTED:password]`,
  },
  {
    category: 'netrc_password',
    pattern: /(^|\n)([ \t]*password[ \t]+)(?!\[REDACTED:)(\S+)/gi,
    replace: (_m, lead, prefix) => `${lead}${prefix}[REDACTED:password]`,
  },
  {
    category: 'slack_token',
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    replace: '[REDACTED:slack_token]',
  },
  {
    category: 'github_token',
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{22,})\b/g,
    replace: '[REDACTED:github_token]',
  },
  {
    category: 'bearer_token',
    pattern: /\bBearer\s+[A-Za-z0-9._-]{20,}/g,
    replace: 'Bearer [REDACTED:token]',
  },
  {
    category: 'env_secret',
    pattern: /(^|\n)([ \t]*(?:export\s+)?[A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API[_-]?KEY|PRIVATE[_-]?KEY)[A-Za-z0-9_]*[ \t]*[:=][ \t]*)(?!\[REDACTED:)(\S{8,})/gi,
    replace: (_m, lead, prefix) => `${lead}${prefix}[REDACTED:secret]`,
  },
  {
    category: 'ssn',
    pattern: /\b\d{3}-\d{2}-\d{4}\b/g,
    replace: '[REDACTED:ssn]',
  },
  {
    category: 'payment_card',
    pattern: /\b(?:\d[ -]?){13,19}\b/g,
    replace: (match) => {
      const digits = match.replace(/[^0-9]/g, '');
      if (digits.length < 13 || digits.length > 19) return match;
      // Require either separators or known card prefixes (Visa/MC/Amex/Discover) + Luhn
      const looksLikeCard = /^(?:4\d{12}(?:\d{3})?|5[1-5]\d{14}|3[47]\d{13}|6(?:011|5\d{2})\d{12})$/.test(digits);
      if (looksLikeCard && passesLuhn(digits)) {
        return '[REDACTED:card]';
      }
      return match;
    },
  },
];

/**
 * Redact known secrets, credentials, and high-confidence PII patterns from text.
 * Preserves Concordium DIDs, commit SHAs, UUIDs, and normal code identifiers.
 */
export function redactSensitiveText(input: string): RedactionResult {
  if (!input || typeof input !== 'string') {
    return { text: '', redacted: false, categories: [] };
  }
  let text = input;
  const categories = new Set<string>();

  for (const rule of REDACTION_RULES) {
    const before = text;
    if (typeof rule.replace === 'string') {
      text = text.replace(rule.pattern, rule.replace);
    } else {
      text = text.replace(rule.pattern, rule.replace);
    }
    if (text !== before) {
      categories.add(rule.category);
    }
  }

  return {
    text,
    redacted: categories.size > 0,
    categories: [...categories],
  };
}

/**
 * Validate and sanitize lobby message content before persistence or fan-out.
 */
export function validateLobbyMessageContent(
  content: unknown,
  maxChars = MAX_LOBBY_MESSAGE_CHARS,
): MessageValidationResult {
  if (typeof content !== 'string') {
    return { ok: false, error: 'message content must be a string' };
  }
  if (content.length > maxChars) {
    return {
      ok: false,
      error: `message exceeds maximum length of ${maxChars} characters (got ${content.length})`,
    };
  }
  const res = redactSensitiveText(content);
  return {
    ok: true,
    content: res.text,
    redacted: res.redacted,
    categories: res.categories,
  };
}
