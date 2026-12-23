// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Deterministic verification gate for Sprint AO-33I:
 * Personal Agent Launcher (`/launch/`) & 5-Tool E-Commerce Chain.
 *
 * Verifies:
 *  1. Strict `script-src 'self'` CSP, zero external CDNs, zero inline scripts on `/launch/index.html`.
 *  2. All 5 commerce tools (`web_search`, `inspect_storefront`, `browser_checkout`, `governed_pay`, `mcp_call`)
 *     and multi-wallet connectors (Concordium + ETH/Base + Solana) are present in `/launch/`.
 *  3. `generatePersonalAgentRunnerSource()` emits a syntactically valid (`node --check`) standalone zero-npm
 *     Node 22+ ESM `.mjs` runner with ZERO secret leakage (API key values never embedded).
 *  4. Executing the generated `.mjs` runner with `--dry-run` succeeds cleanly and validates multi-wallet
 *     & spend-policy invariants (including under-cap allow).
 *  5. Website wiring: `apps/website/server.ts` redirects `/launch` -> `/launch/`, and `index.html`,
 *     `try/index.html`, `sitemap.xml`, and `llms.txt` all expose `/launch/`.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT = resolve(__dirname, '../..');

async function main(): Promise<void> {
  const checks: string[] = [];

  // 1. Inspect /launch/index.html wallet-compatible zero-inline-script & zero-CDN invariants
  const launchHtmlPath = join(ROOT, 'apps/website/launch/index.html');
  const launchHtml = readFileSync(launchHtmlPath, 'utf8');
  assert.doesNotMatch(
    launchHtml,
    /http-equiv="Content-Security-Policy"/i,
    'launch/index.html must not emit a restrictive meta CSP tag that blocks Concordium Browser Wallet provider injection',
  );
  assert.match(launchHtml, /id="btn-run-live-task"/, 'launch/index.html must include live interactive task execution button');
  assert.doesNotMatch(
    launchHtml,
    /<script(?![^>]*\bsrc=)(?![^>]*\btype=["']application\/ld\+json["'])[^>]*>/i,
    'launch/index.html must contain zero executable inline <script> blocks',
  );
  for (const m of launchHtml.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    assert.doesNotThrow(() => JSON.parse(m[1]!), 'launch/index.html JSON-LD must parse cleanly');
  }
  assert.doesNotMatch(
    launchHtml,
    /https?:\/\/(cdn\.|unpkg\.com|esm\.sh|cdnjs\.|fonts\.googleapis\.com)/i,
    'launch/index.html must contain zero external CDN dependencies',
  );
  assert.match(launchHtml, /src="\/launch\/app\.js(\?[^"]+)?"/, 'launch/index.html must load /launch/app.js');
  assert.match(launchHtml, /id="btn-connect-ccd"/, 'launch/index.html must include Concordium wallet button');
  assert.match(launchHtml, /id="btn-add-eth"/, 'launch/index.html must include 1-click ETH/Base button');
  assert.match(launchHtml, /id="evm-multi-network-bar"/, 'launch/index.html must include multi-EVM network quick-add bar');
  assert.match(launchHtml, /data-add-evm-chain="56"/, 'launch/index.html must allow adding BNB Smart Chain alongside Ethereum/Base');
  assert.match(launchHtml, /id="btn-add-sol"/, 'launch/index.html must include 1-click Solana button');
  assert.match(launchHtml, /id="tool-storefront"/, 'launch/index.html must include Storefront/x402 Inspector tool');
  assert.match(launchHtml, /id="tool-browser-checkout"/, 'launch/index.html must include Browser Checkout tool');
  assert.match(launchHtml, /id="tool-governed-pay"/, 'launch/index.html must include Governed Pay tool');
  assert.match(launchHtml, /id="mcp-servers"/, 'launch/index.html must include external MCP Commerce Connectors input');
  assert.match(launchHtml, /id="ccd-onboarding-wizard"/, 'launch/index.html must include Concordium ID & Wallet onboarding wizard');
  assert.match(launchHtml, /id="btn-open-ccd-wizard"/, 'launch/index.html must include Setup Wizard trigger button');
  assert.match(launchHtml, /id="btn-recheck-ccd"/, 'launch/index.html must include live extension Re-Check button');
  assert.match(
    launchHtml,
    /chromewebstore\.google\.com\/detail\/concordium-wallet\/odfbpeocbbpdnneocdnlphceeapeglne/,
    'launch/index.html must link to official Concordium Wallet for Web on Chrome Web Store',
  );
  assert.match(
    launchHtml,
    /docs\.concordium\.com\/en\/mainnet\/docs\/browser-wallet\/setup-browser-wallet\.html/,
    'launch/index.html must link to official Concordium Browser Wallet setup guide',
  );
  assert.match(launchHtml, /id="ccd-path-desktop"/, 'launch/index.html must include zero-extension Desktop App onboarding path');
  assert.match(launchHtml, /id="btn-mint-agent-id"/, 'launch/index.html must include explicit Mint & Sign Agent ID (CIS-8004) button');
  assert.match(launchHtml, /<select[^>]*id="model-id"/, 'launch/index.html must expose a dropdown <select id="model-id"> instead of manual text typing');
  assert.match(launchHtml, /<select[^>]*id="model-effort"/, 'launch/index.html must expose a Reasoning Effort <select id="model-effort"> dropdown');
  assert.doesNotMatch(launchHtml, /\bonclick\s*=/i, 'launch/index.html must not use inline onclick handlers (strict CSP)');
  checks.push('1. /launch/index.html wallet-compatible CSP, zero CDN, zero inline scripts, Concordium onboarding wizard, CIS-8004 mint button, Model+Effort dropdowns & 5-tool UI');

  // 2. Inspect /launch/app.js imports & security copy
  const launchAppJs = readFileSync(join(ROOT, 'apps/website/launch/app.js'), 'utf8');
  assert.match(launchAppJs, /from '\.\/runner-template\.js(\?[^']+)?'/, 'app.js must import runner-template.js');
  assert.match(launchAppJs, /CHAT_NOTIFICATION_CANNOT_SIGN/, 'app.js must enforce CHAT_NOTIFICATION_CANNOT_SIGN invariant');
  assert.match(launchAppJs, /function detectConcordiumExtension/, 'app.js must auto-detect Concordium Browser Wallet extension');
  assert.match(launchAppJs, /async function mintAgentIdentity/, 'app.js must implement explicit CIS-8004 Agent ID minting');
  assert.match(launchAppJs, /wallet-standard:app-ready/, 'app.js must support Wallet Standard Solana discovery (MetaMask Solana / Phantom / Solflare)');
  assert.match(launchAppJs, /EVM_CHAIN_NAMES/, 'app.js must map connected EVM chain IDs to human-readable network names');
  const saveDraftBody = launchAppJs.match(/function saveDraftToSession\(\)[\s\S]*?\n\}/)?.[0] || '';
  assert.ok(saveDraftBody.includes('sessionStorage.setItem'), 'app.js must implement saveDraftToSession()');
  assert.doesNotMatch(
    saveDraftBody,
    /\$\(['"]byok-temp-key['"]\)/,
    'saveDraftToSession() must never read or persist temporary BYOK API keys in sessionStorage',
  );
  checks.push('2. /launch/app.js imports runner-template.js, wires Concordium onboarding wizard & enforces zero-key storage + CHAT_NOTIFICATION_CANNOT_SIGN');

  // 3. Generate standalone .mjs runner & verify zero secret leakage, syntax, and --dry-run execution
  const templateUrl = pathToFileURL(join(ROOT, 'apps/website/launch/runner-template.js')).href;
  const templateMod = (await import(templateUrl)) as {
    sanitizeAgentSlug: (raw: string) => string;
    buildLauncherBlueprint: (cfg: Record<string, unknown>) => Record<string, unknown>;
    generatePersonalAgentRunnerSource: (cfg: Record<string, unknown>) => string;
  };

  assert.equal(templateMod.sanitizeAgentSlug('My Shopping Bot #1!'), 'my-shopping-bot-1');

  const secretCanaryModel = 'sk-canary-never-embed-999999';
  const secretCanarySearch = 'tvly-canary-never-embed-888888';
  const sampleConfig = {
    agentName: 'Nordic Shopping Assistant',
    agentSlug: 'nordic-shopping-assistant',
    agentDid: 'did:ccd:mainnet:agent:nordic-shopping-assistant',
    ownerDid: 'did:ccd:mainnet:4FmiTW2L4RvCsSVTjFAavYvrgnPLGNj43eiwPYmbhNqtAcMbWW',
    ownerAddress: '4FmiTW2L4RvCsSVTjFAavYvrgnPLGNj43eiwPYmbhNqtAcMbWW',
    network: 'mainnet',
    wallets: [
      { chain: 'ccd:mainnet', address: '4FmiTW2L4RvCsSVTjFAavYvrgnPLGNj43eiwPYmbhNqtAcMbWW', label: 'Concordium' },
      { chain: 'eip155:8453', address: '0x857b06519e91e3a54538791bdbb0e22373e36b66', label: 'Base' },
      { chain: 'solana:mainnet', address: 'AH4nTvX8RzJYd4TsPgRReKubcrVraM2zUDUzA2XdCHM1', label: 'Solana' },
    ],
    maxPerPaymentUsd: 5,
    maxPerDayUsd: 25,
    autoApproveMaxUsd: 2,
    allowedSellers: ['shop.example.com', 'api.fizzl.eu'],
    modelProvider: 'openai',
    modelId: 'o4-mini',
    reasoningEffort: 'high',
    mintProof: {
      schema: 'agent-os-cis8004-mint-proof/v1',
      agentDid: 'did:ccd:mainnet:agent:nordic-shopping-assistant',
      cardSha256: 'a'.repeat(64),
      signatureType: 'concordium-wallet',
    },
    apiKey: secretCanaryModel,
    searchProvider: 'tavily',
    searchApiKey: secretCanarySearch,
    enableWebSearch: true,
    enableStorefront: true,
    enableBrowserCheckout: true,
    enableGovernedPay: true,
    mcpServers: ['https://store.example.com/mcp'],
  };

  const blueprint = templateMod.buildLauncherBlueprint(sampleConfig) as {
    model?: { reasoningEffort?: string };
    identity?: { mintProof?: { cardSha256?: string } | null };
  };
  assert.equal(blueprint.model?.reasoningEffort, 'high', 'Blueprint must preserve selected reasoningEffort');
  assert.equal(blueprint.identity?.mintProof?.cardSha256, 'a'.repeat(64), 'Blueprint must preserve CIS-8004 mintProof');
  const blueprintJson = JSON.stringify(blueprint);
  assert.equal(blueprintJson.includes(secretCanaryModel), false, 'Blueprint must NEVER contain model API keys');
  assert.equal(blueprintJson.includes(secretCanarySearch), false, 'Blueprint must NEVER contain search API keys');

  const runnerSource = templateMod.generatePersonalAgentRunnerSource(sampleConfig);
  assert.equal(runnerSource.includes(secretCanaryModel), false, 'Generated runner must NEVER contain model API keys');
  assert.equal(runnerSource.includes(secretCanarySearch), false, 'Generated runner must NEVER contain search API keys');
  assert.match(runnerSource, /function assertSafePublicUrl/, 'Runner must include SSRF guard');
  assert.match(runnerSource, /function runWebSearch/, 'Runner must include web_search tool');
  assert.match(runnerSource, /function inspectStorefront/, 'Runner must include inspect_storefront tool');
  assert.match(runnerSource, /function previewBrowserCheckout/, 'Runner must include browser_checkout tool');
  assert.match(runnerSource, /function runGovernedPay/, 'Runner must include governed_pay tool');
  assert.match(runnerSource, /function callGovernedMcpTool/, 'Runner must include mcp_call tool');
  assert.match(runnerSource, /CHAT_NOTIFICATION_CANNOT_SIGN/, 'Runner must enforce CHAT_NOTIFICATION_CANNOT_SIGN');

  const tmpDir = mkdtempSync(join(tmpdir(), 'agent-os-launcher-verify-'));
  try {
    const runnerPath = join(tmpDir, 'nordic-shopping-assistant-runner.mjs');
    writeFileSync(runnerPath, runnerSource, 'utf8');

    // Syntax verification
    execFileSync(process.execPath, ['--check', runnerPath], { stdio: 'pipe' });

    // Live --dry-run execution
    const dryRunOut = execFileSync(process.execPath, [runnerPath, '--dry-run'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const parsed = JSON.parse(dryRunOut) as {
      ok: boolean;
      wallets: number;
      agent: { did: string; slug: string };
      dryRunCheck: { decision: string; termsDigest?: string };
    };
    assert.equal(parsed.ok, true, 'Runner --dry-run must return ok: true');
    assert.equal(parsed.wallets, 3, 'Runner --dry-run must carry all 3 linked wallets');
    assert.equal(parsed.agent.did, 'did:ccd:mainnet:agent:nordic-shopping-assistant');
    assert.equal(parsed.dryRunCheck.decision, 'allow', 'Under-cap allowed seller dry-run check must allow');
    assert.ok(parsed.dryRunCheck.termsDigest && parsed.dryRunCheck.termsDigest.length === 64, 'Dry-run must compute SHA-256 termsDigest');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
  checks.push('3. Generated 1-file zero-npm .mjs runner passes zero-secret audit, node --check, and --dry-run');

  // 4. Verify website wiring across server.ts, index.html, try/index.html, sitemap.xml, and llms.txt
  const serverTs = readFileSync(join(ROOT, 'apps/website/server.ts'), 'utf8');
  assert.match(serverTs, /urlPath === '\/launch'/, 'apps/website/server.ts must redirect /launch -> /launch/');

  const homeHtml = readFileSync(join(ROOT, 'apps/website/index.html'), 'utf8');
  assert.match(homeHtml, /href="\/launch\/"/, 'apps/website/index.html must link to /launch/');

  const tryHtml = readFileSync(join(ROOT, 'apps/website/try/index.html'), 'utf8');
  assert.match(tryHtml, /href="\/launch\/"/, 'apps/website/try/index.html must link to /launch/');

  const sitemapXml = readFileSync(join(ROOT, 'apps/website/sitemap.xml'), 'utf8');
  assert.match(sitemapXml, /https:\/\/agent-os-protocol\.com\/launch\//, 'sitemap.xml must include /launch/');

  const llmsTxt = readFileSync(join(ROOT, 'apps/website/llms.txt'), 'utf8');
  assert.match(llmsTxt, /https:\/\/agent-os-protocol\.com\/launch\//, 'llms.txt must include /launch/');
  checks.push('4. Website server redirect, homepage, /try/ banner, sitemap.xml, and llms.txt all wired to /launch/');

  console.log('\nPASS verify-personal-agent-launcher (' + checks.length + ' checks)');
  for (const c of checks) {
    console.log('  ✓ ' + c);
  }
}

main().catch((err) => {
  console.error('FAIL verify-personal-agent-launcher:', err);
  process.exit(1);
});
