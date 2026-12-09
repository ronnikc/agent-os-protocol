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

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  inspectMachinePrerequisites,
  probeRemoteLobbyBridge,
  testProviderConnection,
} from '@agent-os-protocol/protocol-core';
import { probeOsSandboxCapabilities } from '@agent-os/adapters';
import { discoverLocalModels } from '@agent-os/providers';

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

async function runDoctor(args: string[]): Promise<void> {
  const asJson = args.includes('--json');
  const skipLocalProbe = args.includes('--no-local-probe');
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

  // Preserve all legacy v1 JSON keys while adding full v2 cross-platform diagnostics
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

  console.log('\nCLI Runtimes (Optional when using Local/Cloud API mode):');
  for (const [k, v] of Object.entries(machine.runtimes)) {
    console.log(`  - ${k.padEnd(12)} ${v.installed ? `installed (${v.version})` : 'not found'}`);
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
