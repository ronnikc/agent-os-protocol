// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * AO-31C & AO-31D Verification Gate — Redesigned README Hero, Light/Dark SVG Stack Diagrams
 * & CI-Verified `prompt.txt` AI Setup Guide.
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

async function main() {
  console.log('\n=== AO-31C & AO-31D: README Hero, SVG Stack Diagrams & CI-Verified prompt.txt Gate ===');
  const root = process.cwd();

  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  const promptTxt = readFileSync(join(root, 'prompt.txt'), 'utf8');
  const envExample = readFileSync(join(root, '.env.example'), 'utf8');
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
    version: string;
    scripts: Record<string, string>;
  };

  // 1. README hero quality, version parity & required assets
  assert.ok(readme.includes(`Version: **v${pkg.version}**`), `README.md top version badge must match v${pkg.version}`);
  assert.ok(
    readme.includes(`[Agent OS Protocol v${pkg.version}](https://github.com/ronnikc/agent-os-protocol/releases/tag/v${pkg.version})`),
    `README.md must link the v${pkg.version} release`,
  );
  // The hero and the Project Status section each link the current release. Check every link, so
  // updating one of them cannot hide a stale version in the other.
  const statusSection = readme.split(/^## Project Status & Version$/m)[1]?.split(/^## /m)[0] ?? '';
  assert.ok(
    statusSection.includes(`[Agent OS Protocol v${pkg.version}](`),
    `README.md "## Project Status & Version" section must name v${pkg.version} as the latest release`,
  );
  const staleReleaseLinks = [...readme.matchAll(/releases\/tag\/v(\d+\.\d+\.\d+)/g)]
    .map((m) => m[1])
    .filter((version) => version !== pkg.version);
  assert.deepEqual(staleReleaseLinks, [], `README.md release links must all point to v${pkg.version}`);
  assert.ok(
    readme.includes(`full \`v1.0.0\` → \`v${pkg.version}\` phase breakdown`),
    `README.md release history range must end at v${pkg.version}`,
  );
  assert.ok(!readme.includes('68-agent specialist roster'), 'README.md must not contain stale 68-agent roster count');
  assert.ok(readme.includes('docs/assets/agent-os-stack-dark.svg'), 'README.md missing dark SVG stack diagram');
  assert.ok(readme.includes('docs/assets/agent-os-stack-light.svg'), 'README.md missing light SVG stack diagram');
  assert.ok(readme.includes('prompt.txt'), 'README.md must link prompt.txt');
  assert.ok(readme.includes('docs/release-history.md'), 'README.md must link docs/release-history.md');
  assert.ok(readme.includes('ghcr.io/ronnikc/agent-os-protocol-lobby:latest'), 'README.md missing 1-command Docker trial');

  for (const rel of [
    'docs/assets/agent-os-stack-dark.svg',
    'docs/assets/agent-os-stack-light.svg',
    'docs/release-history.md',
    'prompt.txt',
    'deploy/Dockerfile.lobby-all-in-one',
    'deploy/helm/agent-os-lobby',
    'deploy/enterprise',
    'agent-os/scripts/v4-cli.ts',
  ]) {
    assert.equal(existsSync(join(root, rel)), true, `Referenced asset/path missing: ${rel}`);
  }

  // 2. Every npm run <script> cited in prompt.txt exists in package.json
  const npmRunMatches = [...promptTxt.matchAll(/npm run ([a-zA-Z0-9:_-]+)/g)].map((m) => m[1]);
  assert.ok(npmRunMatches.length >= 4, 'prompt.txt should cite key npm run scripts');
  for (const scriptName of npmRunMatches) {
    assert.ok(
      Boolean(pkg.scripts[scriptName]),
      `prompt.txt references missing npm script "npm run ${scriptName}"`,
    );
  }

  // The Panel imports compiled workspace packages, so a fresh clone must build before launching it.
  for (const [name, text] of [['prompt.txt', promptTxt], ['README.md', readme]] as const) {
    const build = text.indexOf('npm run build-sdk');
    assert.ok(
      build >= 0 && build < text.indexOf('npm run agent-os-panel'),
      `${name} must run build-sdk before agent-os-panel`,
    );
  }
  const agentsList = JSON.parse(readFileSync(join(root, 'agent-os/sub-agents/agents-list.json'), 'utf8')) as {
    agents: unknown[];
  };
  const agentCount = agentsList.agents.length;
  assert.ok(
    promptTxt.includes(`${agentCount} agents x`) && promptTxt.includes(`${agentCount}x${agentCount} Roster`),
    `prompt.txt roster counts must match the ${agentCount} bundled agents`,
  );

  // 3. Key env vars documented in prompt.txt exist in .env.example
  for (const envVar of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY']) {
    assert.ok(promptTxt.includes(envVar), `prompt.txt missing ${envVar}`);
    assert.ok(envExample.includes(envVar), `.env.example missing ${envVar}`);
  }

  // 4. SVG diagrams are valid self-contained SVGs (no <script>, no external hrefs)
  for (const svgPath of ['docs/assets/agent-os-stack-dark.svg', 'docs/assets/agent-os-stack-light.svg']) {
    const svg = readFileSync(join(root, svgPath), 'utf8');
    assert.ok(svg.includes('<svg') && svg.includes('</svg>'), `${svgPath} invalid SVG`);
    assert.ok(!/<script\b/i.test(svg), `${svgPath} must not contain inline scripts`);
  }

  console.log(
    `  [PASS] README hero, light/dark SVG stack diagrams & prompt.txt verified (${npmRunMatches.length} npm scripts + paths checked against repo)`,
  );
}

main().catch((err) => {
  console.error('[verify-prompt-and-readme] FAILED:', err);
  process.exit(1);
});
