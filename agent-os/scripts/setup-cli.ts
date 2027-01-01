// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Agent OS Protocol — Cross-Platform Setup & Environment Doctor v2 CLI (`agent-os doctor` & `agent-os setup`).
 *
 * - `agent-os doctor [--json]`: inspects Node, Git (+ identity), GitHub CLI (`gh` + auth),
 *   shells (`pwsh`/`powershell.exe`/`zsh`/`bash`), `node:sqlite`, optional Docker/Podman,
 *   CLI runtimes, BYOK env vars, and live local LLMs (Unsloth :8888, Ollama :11434, LM Studio :1234),
 *   returning exact Windows (`winget`/`scoop`), macOS (`brew`), and Linux (`apt`/`dnf`/`pacman`)
 *   install recipes for any missing tools.
 * - `agent-os setup [--provider unsloth-local|ollama-local|lmstudio-local|anthropic-compatible|openai-compatible|gemini-compatible]
 *                   [--base-url <url>] [--model <id>] [--harness auto|structured|minimal-shell]
 *                   [--shell <name>] [--lobby-url <url>] [--write-env <path>] [--test] [--json]`:
 *   Non-secret configuration wizard that writes clean `.env` defaults without silently
 *   installing OS packages or persisting raw API keys.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  inspectMachinePrerequisites,
  probeRemoteLobbyBridge,
  testProviderConnection,
} from '@agent-os-protocol/protocol-core';
import { probeOsSandboxCapabilities } from '@agent-os/adapters';
import { DEFAULT_LOCAL_ENGINE_ALLOWLIST, discoverLocalModels } from '@agent-os/providers';

function argValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

export function mergeNonSecretEnvFile(existingText: string, updates: Record<string, string>): string {
  const lines = existingText ? existingText.split(/\r?\n/) : [];
  const seen = new Set<string>();
  const out = lines.map((line) => {
    const m = line.match(/^\s*#?\s*([A-Z0-9_]+)\s*=/);
    if (!m) return line;
    const key = m[1];
    if (Object.prototype.hasOwnProperty.call(updates, key)) {
      seen.add(key);
      return `${key}=${updates[key]}`;
    }
    return line;
  });
  for (const [k, v] of Object.entries(updates)) {
    if (!seen.has(k)) out.push(`${k}=${v}`);
  }
  return out.join('\n').replace(/\n*$/, '\n');
}

function detectBrowserCdpBinary(): { available: boolean; browser?: string; path?: string } {
  const winCandidates = [
    { name: 'chrome', path: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' },
    { name: 'chrome', path: 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe' },
    { name: 'msedge', path: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' },
    { name: 'msedge', path: 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe' },
  ];
  const macCandidates = [
    { name: 'chrome', path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
    { name: 'msedge', path: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' },
    { name: 'chromium', path: '/Applications/Chromium.app/Contents/MacOS/Chromium' },
  ];
  if (process.platform === 'win32') {
    for (const c of winCandidates) {
      if (existsSync(c.path)) return { available: true, browser: c.name, path: c.path };
    }
  } else if (process.platform === 'darwin') {
    for (const c of macCandidates) {
      if (existsSync(c.path)) return { available: true, browser: c.name, path: c.path };
    }
  }
  const bins = process.platform === 'win32' ? ['chrome', 'msedge'] : ['chromium', 'chromium-browser', 'google-chrome', 'microsoft-edge'];
  const probe = process.platform === 'win32' ? 'where' : 'which';
  for (const bin of bins) {
    try {
      const out = execFileSync(probe, [bin], { encoding: 'utf8', stdio: 'pipe', windowsHide: true }).trim();
      if (out) return { available: true, browser: bin, path: out.split(/\r?\n/)[0] };
    } catch {
      // not found
    }
  }
  return { available: false };
}

async function probeReadOnlyEndpoint(url: string, timeoutMs = 3_000): Promise<{ reachable: boolean; status?: number; error?: string }> {
  try {
    const res = await fetch(url, { method: 'GET', signal: AbortSignal.timeout(timeoutMs) });
    return { reachable: res.ok, status: res.status };
  } catch (err) {
    return { reachable: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function runDoctor(args: string[]): Promise<void> {
  const asJson = args.includes('--json');
  const isFull = args.includes('--full');
  const onlineProbes = args.includes('--online');
  const skipLocalProbe = args.includes('--no-local-probe');
  const repoRoot = resolve(import.meta.dirname, '..', '..');
  const machine = inspectMachinePrerequisites();
  const localModels = skipLocalProbe
    ? {
        unsloth: { reachable: false, baseUrl: 'http://127.0.0.1:8888', models: [] as string[] },
        ollama: { reachable: false, baseUrl: 'http://127.0.0.1:11434/v1', models: [] as string[] },
        lmstudio: { reachable: false, baseUrl: 'http://127.0.0.1:1234/v1', models: [] as string[] },
        allModels: [] as Array<{ provider: string; model: string; baseUrl: string }>,
      }
    : await discoverLocalModels({ timeoutMs: 1_200 }).catch(() => ({
        unsloth: { reachable: false, baseUrl: 'http://127.0.0.1:8888', models: [] as string[] },
        ollama: { reachable: false, baseUrl: 'http://127.0.0.1:11434/v1', models: [] as string[] },
        lmstudio: { reachable: false, baseUrl: 'http://127.0.0.1:1234/v1', models: [] as string[] },
        allModels: [] as Array<{ provider: string; model: string; baseUrl: string }>,
      }));

  const gitCheck = machine.prerequisites.find((p) => p.id === 'git');
  const sqliteCheck = machine.prerequisites.find((p) => p.id === 'sqlite');
  const sandbox = probeOsSandboxCapabilities();

  let fullStack: Record<string, unknown> | undefined;
  if (isFull) {
    const browserBinary = detectBrowserCdpBinary();
    const cdpDebugProbe = skipLocalProbe
      ? { reachable: false, skipped: true }
      : await probeReadOnlyEndpoint('http://127.0.0.1:9222/json/version', 600);
    const sbomScriptPath = join(repoRoot, 'scripts', 'generate-sbom.mjs');
    const sbomOutputPath = join(repoRoot, 'agent-os-sbom.cdx.json');
    const sbomExists = existsSync(sbomOutputPath);
    const sbomAgeHours = sbomExists
      ? Number(((Date.now() - statSync(sbomOutputPath).mtimeMs) / 3_600_000).toFixed(2))
      : null;

    const networkProbes = onlineProbes
      ? {
          skipped: false,
          fizzlTestnetSupported: await probeReadOnlyEndpoint('https://ccd-facilitator.fizzl.eu/supported', 3_000),
          fizzlMainnetSupported: await probeReadOnlyEndpoint('https://checkout.fizzl.eu/supported', 3_000),
        }
      : {
          skipped: true,
          hint: 'Pass --online to run read-only Fizzl /supported & Concordium network checks.',
        };

    fullStack = {
      node: {
        version: machine.nodeVersion,
        meetsMinimum: true,
      },
      osSandbox: {
        activeTier: sandbox.activeTier,
        nativeBackend: sandbox.nativeBackend,
        nativeAvailable: sandbox.nativeAvailable,
        rootless: sandbox.rootless,
      },
      browserCdp: {
        binary: browserBinary,
        loopbackDebugger9222: cdpDebugProbe,
      },
      localLlmAndByok: {
        discoveredLocalModels: localModels.allModels.length,
        providersEnvPresent: machine.providersEnvPresent,
      },
      lobbyStore: {
        configuredBackend: (process.env.AGENT_OS_LOBBY_STORE_BACKEND || 'sqlite').toLowerCase(),
        sqliteAvailable: Boolean(sqliteCheck?.installed),
        walSupported: Boolean(sqliteCheck?.installed),
      },
      mcpProxy: {
        cliReady: existsSync(join(repoRoot, 'agent-os', 'scripts', 'mcp-proxy-cli.ts')),
        sdkBuilt: existsSync(join(repoRoot, 'packages', 'governance-bridge', 'dist', 'mcp-proxy.js')),
      },
      sbom: {
        generatorReady: existsSync(sbomScriptPath),
        latestSbomPresent: sbomExists,
        latestSbomAgeHours: sbomAgeHours,
      },
      networkProbes,
    };
  }

  const compositorPort = Number(process.env.AGENT_OS_SERVE_LOCAL_PORT ?? 11435) || 11435;
  const compositorHealth = skipLocalProbe
    ? { reachable: false, skipped: true }
    : await (async () => {
        try {
          const response = await fetch(`http://127.0.0.1:${compositorPort}/health`, {
            method: 'GET', signal: AbortSignal.timeout(600), redirect: 'error',
          });
          const data = await response.json() as { schemaVersion?: string; status?: string; loopbackOnly?: boolean };
          return { reachable: response.ok && data.schemaVersion === 'local-compositor/v1' &&
            data.status === 'ready' && data.loopbackOnly === true, status: response.status };
        } catch {
          return { reachable: false };
        }
      })();
  const localCompositor = {
    cliCommand: 'agent-os serve-local',
    defaultBind: `127.0.0.1:${compositorPort}`,
    loopbackOnlyDefault: true,
    localOnlyCloudFailover: false,
    noUniversalChipClaim: true,
    sharedMemoryCountedOnce: true,
    supportedEngineFamilies: DEFAULT_LOCAL_ENGINE_ALLOWLIST.map((e) => e.family),
    gatewayHealth: compositorHealth,
  };

  // Preserve all legacy v1 JSON keys while adding full v2 + Phase 18 --full + Phase 60 compositor diagnostics
  const report = {
    node: machine.nodeVersion,
    platform: machine.platform,
    arch: machine.arch,
    git: { installed: Boolean(gitCheck?.installed), ...(gitCheck?.version ? { version: gitCheck.version } : {}) },
    sqlite: Boolean(sqliteCheck?.installed),
    readyForLocalMode: machine.readyForLocalMode,
    readyForGitWorkflow: machine.readyForGitWorkflow,
    readyForShellTools: machine.readyForShellTools,
    recommendedShell: machine.recommendedShell,
    sandbox,
    prerequisites: machine.prerequisites,
    missingRecipes: machine.missingRecipes,
    runtimes: machine.runtimes,
    providersEnvPresent: machine.providersEnvPresent,
    localModels,
    localCompositor,
    ...(fullStack ? { fullStack } : {}),
  };

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log('Agent OS Protocol — Cross-Platform Environment Doctor v2\n');
  console.log(`  OS / Arch:         ${machine.platform} (${machine.arch})`);
  console.log(`  Recommended Shell: ${machine.recommendedShell}`);
  console.log(
    `  Sandbox Tier:      ${sandbox.activeTier} (backend=${sandbox.nativeBackend}, native=${sandbox.nativeAvailable ? 'ready' : 'unavailable'}, rootless=${sandbox.rootless})`,
  );
  console.log(`  Local Mode Ready:  ${machine.readyForLocalMode ? 'YES' : 'NO (install required tools below)'}\n`);

  console.log('System Prerequisites:');
  for (const p of machine.prerequisites) {
    const icon = p.installed ? '✓' : p.required ? '✗' : '○';
    const ver = p.version ? ` (${p.version})` : '';
    console.log(`  ${icon} ${p.name.padEnd(36)} ${p.installed ? 'ok' : p.required ? 'MISSING' : 'optional'}${ver}`);
    if (p.detail) console.log(`      ${p.detail}`);
  }

  console.log('\nLocal LLM Servers (Auto-Discovered on Loopback):');
  console.log(`  - Unsloth Desktop (:8888)  ${localModels.unsloth.reachable ? `ONLINE (${localModels.unsloth.models.join(', ') || 'ready'})` : 'offline'}`);
  console.log(`  - Ollama (:11434)          ${localModels.ollama.reachable ? `ONLINE (${localModels.ollama.models.join(', ') || 'ready'})` : 'offline'}`);
  console.log(`  - LM Studio (:1234)        ${localModels.lmstudio.reachable ? `ONLINE (${localModels.lmstudio.models.join(', ') || 'ready'})` : 'offline'}`);

  console.log('\nLocal Inference Compositor (`agent-os serve-local`):');
  console.log(
    `  - Default bind:      ${localCompositor.defaultBind} (loopback-only; local_only -> 503 on outage; $0)`,
  );
  console.log(`  - Supported engines: ${localCompositor.supportedEngineFamilies.join(', ')}`);
  console.log(
    `  - Gateway status:    ${compositorHealth.reachable ? 'ONLINE' : 'not running (start with `agent-os serve-local`)'}`,
  );

  console.log('\nCLI Runtimes (Optional when using Local/Cloud API mode):');
  for (const [k, v] of Object.entries(machine.runtimes)) {
    console.log(`  - ${k.padEnd(12)} ${v.installed ? `installed (${v.version})` : 'not found'}`);
  }

  if (fullStack) {
    const fsReport = fullStack as Record<string, any>;
    console.log('\nFull-Stack Integrated Health (`agent-os doctor --full`):');
    console.log(
      `  - Browser CDP:     ${fsReport.browserCdp.binary.available ? `found (${fsReport.browserCdp.binary.browser})` : 'not detected'} · debug :9222=${fsReport.browserCdp.loopbackDebugger9222.reachable ? 'open' : 'closed'}`,
    );
    console.log(
      `  - Lobby Store:     backend=${fsReport.lobbyStore.configuredBackend} · sqlite WAL=${fsReport.lobbyStore.walSupported ? 'ready' : 'unavailable'}`,
    );
    console.log(
      `  - MCP Proxy:       cli=${fsReport.mcpProxy.cliReady ? 'ready' : 'missing'} · sdk=${fsReport.mcpProxy.sdkBuilt ? 'built' : 'unbuilt'}`,
    );
    console.log(
      `  - CycloneDX SBOM:  generator=${fsReport.sbom.generatorReady ? 'ready' : 'missing'} · artifact=${fsReport.sbom.latestSbomPresent ? `present (${fsReport.sbom.latestSbomAgeHours}h old)` : 'not generated yet'}`,
    );
    console.log(
      `  - Network Probes:  ${fsReport.networkProbes.skipped ? 'skipped (pass --online to probe Fizzl /supported)' : `fizzl-testnet=${fsReport.networkProbes.fizzlTestnetSupported.reachable} fizzl-mainnet=${fsReport.networkProbes.fizzlMainnetSupported.reachable}`}`,
    );
  }

  if (machine.missingRecipes.length > 0) {
    console.log(`\nInstall Recipes for Missing Tools (${machine.platform}):`);
    for (const r of machine.missingRecipes) {
      const tag = r.required ? '[REQUIRED]' : '[optional]';
      console.log(`  ${tag} ${r.name}:`);
      for (const cmd of r.commands) {
        console.log(`      ${cmd}`);
      }
    }
  }
}

async function runSetup(args: string[]): Promise<void> {
  const asJson = args.includes('--json');
  const machine = inspectMachinePrerequisites();
  const discovered = await discoverLocalModels({ timeoutMs: 1_200 }).catch(() => null);

  let provider = argValue(args, '--provider');
  let baseUrl = argValue(args, '--base-url');
  let model = argValue(args, '--model');
  const harness = argValue(args, '--harness') || 'auto';
  const shell = argValue(args, '--shell') || '';
  const lobbyUrl = argValue(args, '--lobby-url') || '';
  const writeEnvPath = argValue(args, '--write-env');
  const runProbe = args.includes('--test');

  if (!provider) {
    if (discovered?.unsloth.reachable) {
      provider = 'unsloth-local';
      baseUrl = baseUrl || discovered.unsloth.baseUrl;
      model = model || discovered.unsloth.models[0] || 'unsloth/local-model';
    } else if (discovered?.ollama.reachable) {
      provider = 'ollama-local';
      baseUrl = baseUrl || discovered.ollama.baseUrl;
      model = model || discovered.ollama.models[0] || 'qwen2.5-coder:14b';
    } else if (discovered?.lmstudio.reachable) {
      provider = 'lmstudio-local';
      baseUrl = baseUrl || discovered.lmstudio.baseUrl;
      model = model || discovered.lmstudio.models[0] || 'local-model';
    } else {
      provider = 'unsloth-local';
      baseUrl = baseUrl || 'http://127.0.0.1:8888';
      model = model || 'unsloth/qwen3-coder-30b';
    }
  }

  const envUpdates: Record<string, string> = {
    AGENT_OS_RUNTIME: 'api',
    AGENT_OS_PROVIDER: provider,
    AGENT_OS_HARNESS_PROFILE: harness,
  };
  if (shell) envUpdates.AGENT_OS_SHELL = shell;
  if (provider === 'unsloth-local') {
    if (baseUrl) envUpdates.UNSLOTH_BASE_URL = baseUrl;
    if (model) envUpdates.UNSLOTH_MODEL = model;
  } else if (provider === 'ollama-local') {
    if (baseUrl) envUpdates.OLLAMA_BASE_URL = baseUrl;
    if (model) envUpdates.OLLAMA_MODEL = model;
  } else if (provider === 'lmstudio-local') {
    if (baseUrl) envUpdates.LMSTUDIO_BASE_URL = baseUrl;
    if (model) envUpdates.LMSTUDIO_MODEL = model;
  }
  if (lobbyUrl) {
    envUpdates.AGENT_OS_LOBBY_URL = lobbyUrl;
    envUpdates.AGENT_OS_ALLOW_REMOTE_EXECUTION = '0';
  }

  let connectionTest = null;
  if (runProbe) {
    connectionTest = await testProviderConnection({
      providerId: provider,
      baseUrl,
      model,
      apiKey: process.env.UNSLOTH_AUTH_TOKEN || process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_API_KEY || process.env.OPENAI_API_KEY,
    });
  }

  let remoteBridge = null;
  if (lobbyUrl) {
    remoteBridge = await probeRemoteLobbyBridge({ url: lobbyUrl });
  }

  let wroteEnv: string | null = null;
  if (writeEnvPath) {
    const absEnv = resolve(process.cwd(), writeEnvPath);
    const existing = existsSync(absEnv) ? readFileSync(absEnv, 'utf8') : '';
    writeFileSync(absEnv, mergeNonSecretEnvFile(existing, envUpdates), 'utf8');
    wroteEnv = absEnv;
  }

  const summary = {
    ok: true,
    platform: machine.platform,
    recommendedShell: machine.recommendedShell,
    selectedProvider: provider,
    baseUrl: baseUrl || null,
    model: model || null,
    harnessProfile: harness,
    envUpdates,
    wroteEnv,
    missingRecipes: machine.missingRecipes,
    connectionTest,
    remoteBridge,
  };

  if (asJson) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  console.log('Agent OS Protocol — Guided Setup Summary\n');
  console.log(`  Runtime:         api (${provider})`);
  if (baseUrl) console.log(`  Endpoint:        ${baseUrl}`);
  if (model) console.log(`  Model:           ${model}`);
  console.log(`  Harness Profile: ${harness}`);
  console.log(`  Local Shell:     ${shell || machine.recommendedShell}`);
  if (wroteEnv) {
    console.log(`  Wrote .env:      ${wroteEnv} (non-secret keys only)`);
  } else {
    console.log('\nSuggested non-secret .env entries (pass --write-env .env to save):');
    for (const [k, v] of Object.entries(envUpdates)) {
      console.log(`  ${k}=${v}`);
    }
  }
  if (connectionTest) {
    console.log(`\nProvider Probe: ${connectionTest.ok ? 'PASS' : 'FAIL'} — ${connectionTest.toolCallDetail}`);
  }
  if (remoteBridge) {
    console.log(`\nRemote Lobby Bridge: ${remoteBridge.reachable ? 'REACHABLE' : 'UNREACHABLE'} — ${remoteBridge.security.recommendation}`);
  }
  console.log('\nNext step: run `npm run agent-os-panel` and open http://127.0.0.1:4800');
}

async function main(): Promise<void> {
  const [subcmd, ...rest] = process.argv.slice(2);
  if (subcmd === 'setup') {
    await runSetup(rest);
  } else {
    await runDoctor(subcmd === 'doctor' ? rest : [subcmd, ...rest].filter(Boolean));
  }
}

const isEntry = process.argv[1]?.replace(/\\/g, '/').endsWith('setup-cli.ts');
if (isEntry) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
