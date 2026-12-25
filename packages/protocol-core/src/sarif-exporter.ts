// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 25 Sprint 25.2.0 (`AO-25C`) — OASIS SARIF 2.1.0 & JUnit XML Exporter.
 *
 * Zero-dependency serializer shared across:
 *   - `agent-os audit code --format sarif|junit|json`
 *   - `agent-os concordium contract audit <path> --format sarif|junit|json`
 *   - `agent-os audit attacks --format sarif|junit|json`
 *   - `agent-os roster audit --format sarif|junit|json`
 */

import { createHash } from 'node:crypto';

export type SarifLevel = 'error' | 'warning' | 'note';

export interface SarifRuleDescriptor {
  id: string;
  name?: string;
  shortDescription: string;
  help?: string;
  defaultLevel?: SarifLevel;
}

export interface SarifFindingInput {
  ruleId: string;
  severity: 'critical' | 'high' | 'medium' | 'low' | 'info' | SarifLevel;
  message: string;
  file?: string;
  line?: number;
  snippet?: string;
  remediation?: string;
}

export interface SarifLogInput {
  toolName: string;
  toolVersion: string;
  informationUri?: string;
  rules?: SarifRuleDescriptor[];
  findings: SarifFindingInput[];
  runProperties?: Record<string, unknown>;
}

export interface SarifLog {
  $schema: 'https://json.schemastore.org/sarif-2.1.0.json';
  version: '2.1.0';
  runs: Array<{
    tool: {
      driver: {
        name: string;
        version: string;
        informationUri: string;
        rules: Array<{
          id: string;
          name?: string;
          shortDescription: { text: string };
          help?: { text: string };
          defaultConfiguration: { level: SarifLevel };
        }>;
      };
    };
    properties?: Record<string, unknown>;
    results: Array<{
      ruleId: string;
      level: SarifLevel;
      message: { text: string };
      locations: Array<{
        physicalLocation: {
          artifactLocation: { uri: string };
          region: {
            startLine: number;
            snippet?: { text: string };
          };
        };
      }>;
      partialFingerprints: {
        primaryLocationLineHash: string;
      };
    }>;
  }>;
}

export interface JunitTestCase {
  name: string;
  classname: string;
  passed: boolean;
  failureMessage?: string;
  failureDetails?: string;
  timeSeconds?: number;
}

export interface JunitSuiteInput {
  suiteName: string;
  testCases: JunitTestCase[];
}

const SECRET_SNIPPET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(?:sk|pk)_(?:live|test)_[A-Za-z0-9]{12,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{16,}\b/g,
  /\b(?:ANTHROPIC_API_KEY|OPENAI_API_KEY|GEMINI_API_KEY|CARGO_REGISTRY_TOKEN|NPM_TOKEN)\s*=\s*[^\s"']+/gi,
  /\bBearer\s+[A-Za-z0-9\-._~+/]+=*\b/gi,
];

export function redactSarifSnippet(text: string): string {
  let out = String(text);
  for (const rx of SECRET_SNIPPET_PATTERNS) {
    out = out.replace(rx, '[REDACTED_SECRET]');
  }
  return out;
}

export function normalizeSarifLevel(severity: SarifFindingInput['severity']): SarifLevel {
  switch (severity) {
    case 'critical':
    case 'high':
    case 'error':
      return 'error';
    case 'medium':
    case 'warning':
      return 'warning';
    default:
      return 'note';
  }
}

export function normalizePosixArtifactUri(filePath?: string): string {
  if (!filePath || !filePath.trim()) return 'workspace';
  return filePath
    .trim()
    .replace(/\\/g, '/')
    .replace(/^[A-Za-z]:\//, '')
    .replace(/^\/+/, '');
}

export function toSarifLog(input: SarifLogInput): SarifLog {
  const ruleMap = new Map<string, SarifRuleDescriptor>();
  for (const r of input.rules ?? []) {
    ruleMap.set(r.id, r);
  }
  for (const f of input.findings) {
    if (!ruleMap.has(f.ruleId)) {
      ruleMap.set(f.ruleId, {
        id: f.ruleId,
        shortDescription: f.message.slice(0, 140),
        help: f.remediation,
        defaultLevel: normalizeSarifLevel(f.severity),
      });
    }
  }

  const rules = [...ruleMap.values()]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((r) => ({
      id: r.id,
      ...(r.name ? { name: r.name } : {}),
      shortDescription: { text: redactSarifSnippet(r.shortDescription) },
      ...(r.help ? { help: { text: redactSarifSnippet(r.help) } } : {}),
      defaultConfiguration: { level: r.defaultLevel ?? 'warning' },
    }));

  const results = input.findings.map((f) => {
    const uri = normalizePosixArtifactUri(f.file);
    const startLine = Number.isInteger(f.line) && (f.line ?? 0) >= 1 ? f.line! : 1;
    const messageText = redactSarifSnippet(
      f.remediation ? `${f.message} Remediation: ${f.remediation}` : f.message,
    );
    const snippetText = f.snippet ? redactSarifSnippet(f.snippet) : undefined;
    const fingerprint = createHash('sha256')
      .update(`${f.ruleId}|${uri}|${startLine}|${messageText}`, 'utf8')
      .digest('hex')
      .slice(0, 32);

    return {
      ruleId: f.ruleId,
      level: normalizeSarifLevel(f.severity),
      message: { text: messageText },
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri },
            region: {
              startLine,
              ...(snippetText ? { snippet: { text: snippetText } } : {}),
            },
          },
        },
      ],
      partialFingerprints: {
        primaryLocationLineHash: fingerprint,
      },
    };
  });

  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: input.toolName,
            version: input.toolVersion,
            informationUri: input.informationUri ?? 'https://agent-os-protocol.com/',
            rules,
          },
        },
        ...(input.runProperties ? { properties: input.runProperties } : {}),
        results,
      },
    ],
  };
}

function escapeXml(text: string): string {
  return redactSarifSnippet(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function toJunitXml(input: JunitSuiteInput): string {
  const total = input.testCases.length;
  const failures = input.testCases.filter((tc) => !tc.passed).length;
  const totalTime = input.testCases.reduce((sum, tc) => sum + (tc.timeSeconds ?? 0), 0);

  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites name="${escapeXml(input.suiteName)}" tests="${total}" failures="${failures}" time="${totalTime.toFixed(3)}">`,
    `  <testsuite name="${escapeXml(input.suiteName)}" tests="${total}" failures="${failures}" time="${totalTime.toFixed(3)}">`,
  ];

  for (const tc of input.testCases) {
    const t = (tc.timeSeconds ?? 0).toFixed(3);
    if (tc.passed) {
      lines.push(`    <testcase classname="${escapeXml(tc.classname)}" name="${escapeXml(tc.name)}" time="${t}" />`);
    } else {
      lines.push(`    <testcase classname="${escapeXml(tc.classname)}" name="${escapeXml(tc.name)}" time="${t}">`);
      lines.push(
        `      <failure message="${escapeXml(tc.failureMessage ?? 'Verification failed')}">${escapeXml(tc.failureDetails ?? tc.failureMessage ?? '')}</failure>`,
      );
      lines.push('    </testcase>');
    }
  }

  lines.push('  </testsuite>', '</testsuites>', '');
  return lines.join('\n');
}
