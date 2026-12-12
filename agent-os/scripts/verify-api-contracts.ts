// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * AO-31E Verification Gate — Contract-First OpenAPI 3.1 & AsyncAPI 3.0 Validator
 * + Live Route Parity & Breaking-Change Guard (`npm run verify-api-contracts`).
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

function extractTopLevelIndentedKeys(yamlText: string, sectionHeader: string): string[] {
  const lines = yamlText.split(/\r?\n/);
  const startIdx = lines.findIndex((l) => l.trim() === `${sectionHeader}:`);
  if (startIdx < 0) return [];
  const keys: string[] = [];
  for (let i = startIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!line.startsWith(' ')) break;
    const m = line.match(/^  ([^:\s]+):/);
    if (m) keys.push(m[1]);
  }
  return keys;
}

function extractComponentNames(yamlText: string, subSection: 'schemas' | 'messages'): string[] {
  const lines = yamlText.split(/\r?\n/);
  const compIdx = lines.findIndex((l) => l.trim() === 'components:');
  if (compIdx < 0) return [];
  const subIdx = lines.findIndex((l, idx) => idx > compIdx && l === `  ${subSection}:`);
  if (subIdx < 0) return [];
  const names: string[] = [];
  for (let i = subIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!line.startsWith('    ')) break;
    const m = line.match(/^    ([A-Za-z0-9_-]+):/);
    if (m) names.push(m[1]);
  }
  return names;
}

async function main() {
  console.log('\n=== AO-31E: Formal OpenAPI 3.1 & AsyncAPI 3.0 Control-Plane Contract Gate ===');
  const root = process.cwd();

  const openApiPath = join(root, 'api/openapi.yaml');
  const asyncApiPath = join(root, 'api/asyncapi.yaml');
  const breakingPath = join(root, 'api/accepted-breaking-changes.md');
  assert.equal(existsSync(openApiPath), true, 'api/openapi.yaml missing');
  assert.equal(existsSync(asyncApiPath), true, 'api/asyncapi.yaml missing');
  assert.equal(existsSync(breakingPath), true, 'api/accepted-breaking-changes.md missing');

  const openApi = readFileSync(openApiPath, 'utf8');
  const asyncApi = readFileSync(asyncApiPath, 'utf8');
  const opsRoutes = readFileSync(join(root, 'agent-os/scripts/panel-routes/ops-routes.ts'), 'utf8');

  // 1. OpenAPI 3.1 header, required baseline paths & $ref integrity
  assert.ok(/^openapi:\s*3\.1\.0/m.test(openApi), 'api/openapi.yaml must declare openapi: 3.1.0');
  const paths = extractTopLevelIndentedKeys(openApi, 'paths');
  const schemas = new Set(extractComponentNames(openApi, 'schemas'));

  const requiredPaths = [
    '/health',
    '/metrics',
    '/api/ops/system-health',
    '/api/ops/policy/compile',
    '/api/ops/redteam/run',
    '/api/ops/passport/inspect',
    '/api/ops/rfq/preview',
    '/api/ops/swarm/run',
    '/api/ops/swarm/halt',
    '/api/ops/browser/session/start',
    '/api/ops/browser/session/takeover',
    '/api/ops/browser/session/handback',
    '/api/ops/browser/session/record-step',
    '/api/ops/browser/session/compile-skill',
    '/.well-known/agent.json',
    '/a2a',
    '/mcp',
    '/ag-ui',
  ];
  for (const p of requiredPaths) {
    assert.ok(paths.includes(p), `OpenAPI breaking removal: required path "${p}" missing from api/openapi.yaml`);
  }

  // Every /api/ops/* path documented in OpenAPI must exist in live ops-routes.ts
  for (const p of paths.filter((x) => x.startsWith('/api/ops/'))) {
    assert.ok(opsRoutes.includes(`'${p}'`), `OpenAPI documents "${p}" which is not mounted in ops-routes.ts`);
  }

  // Every $ref '#/components/schemas/X' must resolve to a defined schema
  const openApiRefs = [...openApi.matchAll(/\$ref:\s*['"]#\/components\/schemas\/([^'"]+)['"]/g)].map((m) => m[1]);
  assert.ok(openApiRefs.length >= 10, 'Expected OpenAPI schema $refs');
  for (const ref of openApiRefs) {
    assert.ok(schemas.has(ref), `Dangling OpenAPI $ref: #/components/schemas/${ref}`);
  }

  // 2. AsyncAPI 3.0 header, required channels & $ref integrity
  assert.ok(/^asyncapi:\s*3\.0\.0/m.test(asyncApi), 'api/asyncapi.yaml must declare asyncapi: 3.0.0');
  const channels = extractTopLevelIndentedKeys(asyncApi, 'channels');
  const messages = new Set(extractComponentNames(asyncApi, 'messages'));
  for (const ch of ['lobbyWs', 'panelEventsSse', 'swarmRuntimeSse', 'agUiStreamSse', 'browserViewportSse']) {
    assert.ok(channels.includes(ch), `AsyncAPI breaking removal: channel "${ch}" missing from api/asyncapi.yaml`);
  }
  const asyncRefs = [...asyncApi.matchAll(/\$ref:\s*['"]#\/components\/messages\/([^'"]+)['"]/g)].map((m) => m[1]);
  assert.ok(asyncRefs.length >= 5, 'Expected AsyncAPI message $refs');
  for (const ref of asyncRefs) {
    assert.ok(messages.has(ref), `Dangling AsyncAPI $ref: #/components/messages/${ref}`);
  }

  console.log(
    `  [PASS] OpenAPI 3.1 (${paths.length} paths, ${schemas.size} schemas, 0 dangling $refs, live route parity) & AsyncAPI 3.0 (${channels.length} channels) verified`,
  );
}

main().catch((err) => {
  console.error('[verify-api-contracts] FAILED:', err);
  process.exit(1);
});
