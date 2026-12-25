// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Cross-Platform Fresh-Machine Setup Doctor, Provider Connection & Tool-Calling Probe,
 * and Optional Remote Lobby Bridge Probe (`@agent-os-protocol/protocol-core`).
 *
 * Works identically across Windows (`winget`/`scoop` + PowerShell), macOS (`brew` + Zsh/Bash),
 * and Linux (`apt`/`dnf`/`pacman` + Bash/sh). Never stores or logs raw API keys.
 */

import { execFileSync } from 'node:child_process';
import {
  isMetaMuseProviderId,
  isMetadataEndpointHost,
  isXaiProviderId,
  resolveMetaMuseBaseUrlSafely,
  resolveXaiBaseUrlSafely,
  scrubSecretFromText,
  type EndpointLookup,
} from './provider-endpoint-guard.js';

export type SupportedPlatform = 'win32' | 'darwin' | 'linux';

export interface PrerequisiteInstallRecipes {
  win32: string[];
  darwin: string[];
  linux: string[];
}

export interface PrerequisiteCheck {
  id: 'node' | 'git' | 'gh' | 'pwsh' | 'shell' | 'sqlite' | 'container';
  name: string;
  required: boolean;
  installed: boolean;
  version?: string;
  detail?: string;
  installRecipes: PrerequisiteInstallRecipes;
}

export interface MachineSetupReport {
  platform: SupportedPlatform;
  arch: string;
  nodeVersion: string;
  nodeOk: boolean;
  readyForLocalMode: boolean;
  readyForGitWorkflow: boolean;
  readyForShellTools: boolean;
  recommendedShell: string;
  prerequisites: PrerequisiteCheck[];
  runtimes: Record<'claude-cli' | 'codex-cli' | 'gemini-cli', { installed: boolean; version?: string }>;
  providersEnvPresent: Record<string, boolean>;
  missingRecipes: Array<{ id: string; name: string; required: boolean; commands: string[] }>;
}

export interface CommandProbeResult {
  ok: boolean;
  stdout: string;
}

export interface InspectMachineOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  nodeVersion?: string;
  env?: NodeJS.ProcessEnv;
  probeCommand?: (cmd: string, args: string[]) => CommandProbeResult;
  sqliteAvailable?: boolean;
}

function normalizePlatform(p: NodeJS.Platform): SupportedPlatform {
  if (p === 'win32') return 'win32';
  if (p === 'darwin') return 'darwin';
  return 'linux';
}

function parseSemver(v: string): [number, number, number] {
  const m = v.trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return [0, 0, 0];
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function isNodeVersionSupported(version: string, minMajor = 22, minMinor = 19): boolean {
  const [maj, min] = parseSemver(version);
  return maj > minMajor || (maj === minMajor && min >= minMinor);
}

function defaultProbeCommand(cmd: string, args: string[]): CommandProbeResult {
  try {
    const stdout = execFileSync(cmd, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 4_000,
      windowsHide: true,
    }).trim();
    return { ok: true, stdout };
  } catch {
    return { ok: false, stdout: '' };
  }
}

function firstLine(s: string): string {
  return s.split(/\r?\n/)[0]?.trim() ?? '';
}

export function inspectMachinePrerequisites(opts: InspectMachineOptions = {}): MachineSetupReport {
  const platform = normalizePlatform(opts.platform ?? process.platform);
  const arch = opts.arch ?? process.arch;
  const nodeVersion = opts.nodeVersion ?? process.version;
  const env = opts.env ?? process.env;
  const probe = opts.probeCommand ?? defaultProbeCommand;

  const nodeOk = isNodeVersionSupported(nodeVersion, 22, 19);

  // Git + identity check
  const gitVer = probe('git', ['--version']);
  const gitUser = gitVer.ok ? probe('git', ['config', '--get', 'user.name']) : { ok: false, stdout: '' };
  const gitEmail = gitVer.ok ? probe('git', ['config', '--get', 'user.email']) : { ok: false, stdout: '' };
  const gitIdentityDetail = !gitVer.ok
    ? 'Git is not installed'
    : gitUser.ok && gitEmail.ok && gitUser.stdout && gitEmail.stdout
      ? `Configured as ${gitUser.stdout} <${gitEmail.stdout}>`
      : 'Installed — run `git config --global user.name "..."` and `user.email "..."`';

  // GitHub CLI (`gh`) + auth check
  const ghVer = probe('gh', ['--version']);
  const ghAuth = ghVer.ok ? probe('gh', ['auth', 'status']) : { ok: false, stdout: '' };
  const ghDetail = !ghVer.ok
    ? 'Optional for PR/issue automation'
    : ghAuth.ok
      ? 'Authenticated with GitHub'
      : 'Installed — run `gh auth login` to enable PR/issue workflows';

  // Shells across Windows / macOS / Linux
  const pwshVer = probe('pwsh', ['--version']);
  const ps5Ver = platform === 'win32' ? probe('powershell.exe', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.ToString()']) : { ok: false, stdout: '' };
  const zshVer = platform !== 'win32' ? probe('zsh', ['--version']) : { ok: false, stdout: '' };
  const bashVer = probe('bash', ['--version']);

  let recommendedShell = 'bash';
  let shellInstalled = false;
  let shellVersion = '';
  if (platform === 'win32') {
    if (pwshVer.ok) {
      recommendedShell = 'pwsh';
      shellInstalled = true;
      shellVersion = firstLine(pwshVer.stdout);
    } else if (ps5Ver.ok) {
      recommendedShell = 'powershell.exe';
      shellInstalled = true;
      shellVersion = `Windows PowerShell ${firstLine(ps5Ver.stdout)}`;
    } else if (bashVer.ok) {
      recommendedShell = 'git-bash';
      shellInstalled = true;
      shellVersion = firstLine(bashVer.stdout);
    }
  } else if (platform === 'darwin') {
    if (zshVer.ok) {
      recommendedShell = 'zsh';
      shellInstalled = true;
      shellVersion = firstLine(zshVer.stdout);
    } else if (bashVer.ok) {
      recommendedShell = 'bash';
      shellInstalled = true;
      shellVersion = firstLine(bashVer.stdout);
    }
  } else {
    if (bashVer.ok) {
      recommendedShell = 'bash';
      shellInstalled = true;
      shellVersion = firstLine(bashVer.stdout);
    } else {
      const shVer = probe('/bin/sh', ['-c', 'echo ok']);
      recommendedShell = '/bin/sh';
      shellInstalled = shVer.ok;
      shellVersion = shVer.ok ? 'POSIX /bin/sh' : '';
    }
  }

  // SQLite WAL check
  let sqliteAvailable = opts.sqliteAvailable;
  if (sqliteAvailable === undefined) {
    const sq = probe(process.execPath, ['-e', "import('node:sqlite').then(() => console.log('ok'))"]);
    sqliteAvailable = sq.ok;
  }

  // Optional Tier-2 container engine
  const dockerVer = probe('docker', ['--version']);
  const podmanVer = !dockerVer.ok ? probe('podman', ['--version']) : { ok: false, stdout: '' };
  const containerInstalled = dockerVer.ok || podmanVer.ok;
  const containerVersion = dockerVer.ok ? firstLine(dockerVer.stdout) : podmanVer.ok ? firstLine(podmanVer.stdout) : undefined;

  const prerequisites: PrerequisiteCheck[] = [
    {
      id: 'node',
      name: 'Node.js (>= 22.19)',
      required: true,
      installed: nodeOk,
      version: nodeVersion,
      detail: nodeOk ? 'Supported Node.js runtime' : `Found ${nodeVersion}; upgrade to >= 22.19.0`,
      installRecipes: {
        win32: ['winget install --id OpenJS.NodeJS.LTS -e', 'scoop install nodejs-lts'],
        darwin: ['brew install node@22'],
        linux: [
          'curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs',
          'sudo dnf install -y nodejs',
          'sudo pacman -S nodejs npm',
        ],
      },
    },
    {
      id: 'git',
      name: 'Git',
      required: true,
      installed: gitVer.ok,
      version: gitVer.ok ? firstLine(gitVer.stdout) : undefined,
      detail: gitIdentityDetail,
      installRecipes: {
        win32: ['winget install --id Git.Git -e', 'scoop install git'],
        darwin: ['brew install git', 'xcode-select --install'],
        linux: ['sudo apt-get install -y git', 'sudo dnf install -y git', 'sudo pacman -S git'],
      },
    },
    {
      id: 'gh',
      name: 'GitHub CLI (gh)',
      required: false,
      installed: ghVer.ok,
      version: ghVer.ok ? firstLine(ghVer.stdout) : undefined,
      detail: ghDetail,
      installRecipes: {
        win32: ['winget install --id GitHub.cli -e', 'scoop install gh'],
        darwin: ['brew install gh'],
        linux: ['sudo apt-get install -y gh', 'sudo dnf install -y gh', 'sudo pacman -S github-cli'],
      },
    },
    {
      id: 'pwsh',
      name: 'PowerShell 7 (pwsh)',
      required: false,
      installed: pwshVer.ok,
      version: pwshVer.ok ? firstLine(pwshVer.stdout) : undefined,
      detail: pwshVer.ok
        ? 'Modern cross-platform PowerShell available'
        : platform === 'win32'
          ? 'Optional upgrade over Windows PowerShell 5.1 (recommended)'
          : 'Optional cross-platform shell',
      installRecipes: {
        win32: ['winget install --id Microsoft.PowerShell -e', 'scoop install pwsh'],
        darwin: ['brew install --cask powershell'],
        linux: [
          'sudo apt-get install -y powershell',
          'sudo dnf install -y powershell',
          'sudo snap install powershell --classic',
        ],
      },
    },
    {
      id: 'shell',
      name: platform === 'win32' ? 'Local Shell (PowerShell / Git Bash)' : 'Local Shell (Zsh / Bash)',
      required: true,
      installed: shellInstalled,
      version: shellVersion || undefined,
      detail: shellInstalled ? `Default shell: ${recommendedShell}` : 'No supported local shell found on PATH',
      installRecipes: {
        win32: ['winget install --id Microsoft.PowerShell -e', 'winget install --id Git.Git -e'],
        darwin: ['brew install bash zsh'],
        linux: ['sudo apt-get install -y bash', 'sudo dnf install -y bash'],
      },
    },
    {
      id: 'sqlite',
      name: 'SQLite WAL (node:sqlite)',
      required: false,
      installed: sqliteAvailable,
      detail: sqliteAvailable ? 'Built-in WAL local lobby store ready' : 'Falling back to JSON store',
      installRecipes: {
        win32: ['winget install --id OpenJS.NodeJS.LTS -e'],
        darwin: ['brew install node@22'],
        linux: ['Upgrade Node.js to >= 22.19.0 for built-in node:sqlite'],
      },
    },
    {
      id: 'container',
      name: 'Docker / Podman (Tier-2 Strict Sandbox)',
      required: false,
      installed: containerInstalled,
      version: containerVersion,
      detail: containerInstalled
        ? 'Strict container isolation available'
        : 'Optional — Tier-1 Snapshot Sandbox works with zero dependencies',
      installRecipes: {
        win32: ['winget install --id Docker.DockerDesktop -e', 'winget install --id RedHat.Podman -e'],
        darwin: ['brew install --cask orbstack', 'brew install podman'],
        linux: ['sudo apt-get install -y podman', 'sudo dnf install -y podman'],
      },
    },
  ];

  // CLI runtimes (optional when using Local/Cloud API mode!)
  const agyBin = platform === 'win32' ? 'agy.cmd' : 'agy';
  const claudeBin = platform === 'win32' ? 'claude.cmd' : 'claude';
  const codexBin = platform === 'win32' ? 'codex.cmd' : 'codex';
  const geminiBin = platform === 'win32' ? 'gemini.cmd' : 'gemini';
  const aRes = probe(agyBin, ['--version']);
  const cRes = probe(claudeBin, ['--version']);
  const xRes = probe(codexBin, ['--version']);
  const gRes = probe(geminiBin, ['--version']);

  const runtimes = {
    'antigravity-agy': { installed: aRes.ok, ...(aRes.ok ? { version: firstLine(aRes.stdout) } : {}) },
    'claude-cli': { installed: cRes.ok, ...(cRes.ok ? { version: firstLine(cRes.stdout) } : {}) },
    'codex-cli': { installed: xRes.ok, ...(xRes.ok ? { version: firstLine(xRes.stdout) } : {}) },
    'gemini-cli': { installed: gRes.ok, ...(gRes.ok ? { version: firstLine(gRes.stdout) } : {}) },
  };

  const providersEnvPresent: Record<string, boolean> = {
    UNSLOTH_BASE_URL: Boolean(env.UNSLOTH_BASE_URL?.trim()),
    UNSLOTH_AUTH_TOKEN: Boolean(env.UNSLOTH_AUTH_TOKEN?.trim()),
    ANTHROPIC_AUTH_TOKEN: Boolean(env.ANTHROPIC_AUTH_TOKEN?.trim()),
    ANTHROPIC_API_KEY: Boolean(env.ANTHROPIC_API_KEY?.trim()),
    OPENAI_API_KEY: Boolean(env.OPENAI_API_KEY?.trim()),
    GEMINI_API_KEY: Boolean(env.GEMINI_API_KEY?.trim()),
    XAI_API_KEY: Boolean(env.XAI_API_KEY?.trim()),
    META_API_KEY: Boolean(env.META_API_KEY?.trim()),
    MODEL_API_KEY: Boolean(env.MODEL_API_KEY?.trim()),
    OLLAMA_BASE_URL: Boolean(env.OLLAMA_BASE_URL?.trim()),
    LMSTUDIO_BASE_URL: Boolean(env.LMSTUDIO_BASE_URL?.trim()),
  };

  const missingRecipes = prerequisites
    .filter((p) => !p.installed)
    .map((p) => ({
      id: p.id,
      name: p.name,
      required: p.required,
      commands: p.installRecipes[platform],
    }));

  return {
    platform,
    arch,
    nodeVersion,
    nodeOk,
    readyForLocalMode: nodeOk && shellInstalled,
    readyForGitWorkflow: gitVer.ok,
    readyForShellTools: shellInstalled,
    recommendedShell,
    prerequisites,
    runtimes,
    providersEnvPresent,
    missingRecipes,
  };
}

export function isLoopbackEndpoint(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export interface TestProviderConnectionParams {
  providerId: string;
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  authScheme?: 'bearer' | 'x-api-key' | 'none';
  testToolCalling?: boolean;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  /** Env consulted by destination guards (e.g. `XAI_ALLOW_CUSTOM_BASE_URL`); defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** DNS seam for the xAI custom-base-URL resolution check. */
  lookup?: EndpointLookup;
}

export interface TestProviderConnectionResult {
  ok: boolean;
  providerId: string;
  baseUrl: string;
  model: string;
  reachable: boolean;
  models: string[];
  toolCallingSupported: boolean;
  toolCallDetail: string;
  latencyMs: number;
  error?: string;
}

const DEFAULT_BASE_URLS: Record<string, string> = {
  'unsloth-local': 'http://127.0.0.1:8888',
  'ollama-local': 'http://127.0.0.1:11434/v1',
  'lmstudio-local': 'http://127.0.0.1:1234/v1',
  'anthropic-compatible': 'https://api.anthropic.com',
  'openai-compatible': 'https://api.openai.com/v1',
  'gemini-compatible': 'https://generativelanguage.googleapis.com/v1beta',
  'xai-compatible': 'https://api.x.ai/v1',
  'meta-muse-compatible': 'https://api.meta.ai/v1',
};

const LOCAL_ONLY_PROVIDERS = new Set(['unsloth-local', 'ollama-local', 'lmstudio-local']);

/**
 * Whether a key read from the environment (rather than typed by the user for this one test) may
 * be sent to `baseUrl` for `providerId`. A BYOK env key is only ever released to the provider's
 * own default origin or the operator's configured `<PROVIDER>_BASE_URL` (for local presets: the
 * preset's default loopback port or its configured base URL, never an arbitrary loopback port). Any other destination needs
 * an explicit one-shot key in the request, so a caller cannot point the test at a server it
 * controls and collect OPENAI_API_KEY / ANTHROPIC_API_KEY / GEMINI_API_KEY.
 */
export function providerEnvKeyAllowedFor(
  providerId: string,
  baseUrl: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const id = isXaiProviderId(providerId)
    ? 'xai-compatible'
    : isMetaMuseProviderId(providerId)
      ? 'meta-muse-compatible'
      : providerId;
  const defaultBase = DEFAULT_BASE_URLS[id];
  if (!defaultBase) return false;
  if (!baseUrl) return true;
  // Local presets are NOT "any loopback port": an agent can listen on 127.0.0.1:<its port> and
  // collect UNSLOTH_AUTH_TOKEN / ANTHROPIC_AUTH_TOKEN. Only the preset's default port or the
  // operator's configured <PRESET>_BASE_URL receives the env key.
  let target: URL;
  try {
    target = new URL(baseUrl);
  } catch {
    return false;
  }
  if (target.username || target.password) return false;
  // The operator's own env pairing (e.g. OPENAI_BASE_URL next to OPENAI_API_KEY) is trusted the
  // same way the runtime trusts it; any other origin is a caller-chosen destination.
  const configured = env[PROVIDER_BASE_URL_ENV[id] ?? '']?.trim();
  for (const candidate of [defaultBase, configured]) {
    if (!candidate) continue;
    try {
      const allowed = new URL(candidate);
      if (target.origin === allowed.origin && (target.protocol === 'https:' || isLoopbackEndpoint(candidate))) return true;
    } catch {
      // ignore a malformed configured URL
    }
  }
  return false;
}

const PROVIDER_BASE_URL_ENV: Record<string, string> = {
  'openai-compatible': 'OPENAI_BASE_URL',
  'anthropic-compatible': 'ANTHROPIC_BASE_URL',
  'gemini-compatible': 'GEMINI_BASE_URL',
  'xai-compatible': 'XAI_BASE_URL',
  'meta-muse-compatible': 'META_BASE_URL',
  'unsloth-local': 'UNSLOTH_BASE_URL',
  'ollama-local': 'OLLAMA_BASE_URL',
  'lmstudio-local': 'LMSTUDIO_BASE_URL',
};

/**
 * Validates URL safety, probes model listing, and runs a 1-turn synthetic tool-calling probe
 * (`ping_tool`) so users verify their local LLM or cloud API works before launching agents.
 */
export async function testProviderConnection(
  params: TestProviderConnectionParams,
): Promise<TestProviderConnectionResult> {
  const startedAt = Date.now();
  const rawProviderId = (params.providerId || 'unsloth-local').trim();
  const isXai = isXaiProviderId(rawProviderId);
  const isMetaMuse = isMetaMuseProviderId(rawProviderId);
  const providerId = isXai ? 'xai-compatible' : isMetaMuse ? 'meta-muse-compatible' : rawProviderId;
  const fetchFn = params.fetchFn ?? fetch;
  const timeoutMs = Math.max(1_000, Math.min(30_000, params.timeoutMs ?? 8_000));
  const isLocalPreset = LOCAL_ONLY_PROVIDERS.has(providerId);
  const refused = (baseUrl: string, detail: string, error: string): TestProviderConnectionResult => ({
    ok: false,
    providerId,
    baseUrl,
    model: params.model || '',
    reachable: false,
    models: [],
    toolCallingSupported: false,
    toolCallDetail: detail,
    latencyMs: Date.now() - startedAt,
    error,
  });

  // Never invent a destination for a key: a provider with no explicit base URL and no known
  // default is refused (previously this fell back to http://127.0.0.1:8888 and sent the key there).
  const defaultBase = DEFAULT_BASE_URLS[providerId];
  if (!params.baseUrl && !defaultBase) {
    return refused('', 'No base URL', `Provider "${providerId}" has no default endpoint; supply a baseUrl.`);
  }
  let baseUrl = (params.baseUrl || defaultBase).replace(/\/+$/, '');

  // xAI: the key may only go to https://api.x.ai (or an opted-in public https gateway).
  if (isXai) {
    const guard = await resolveXaiBaseUrlSafely(baseUrl, { env: params.env ?? process.env, lookup: params.lookup });
    if (!guard.ok) return refused(baseUrl.replace(/\/\/[^/@]*@/, '//'), 'Blocked xAI endpoint', `${guard.code}: ${guard.reason}`);
    baseUrl = guard.baseUrl.replace(/\/+$/, '');
  }

  // Meta Muse Standard: the key may only go to https://api.meta.ai (or an opted-in public https gateway).
  if (isMetaMuse) {
    const guard = await resolveMetaMuseBaseUrlSafely(baseUrl, { env: params.env ?? process.env, lookup: params.lookup });
    if (!guard.ok) return refused(baseUrl.replace(/\/\/[^/@]*@/, '//'), 'Blocked Meta Muse endpoint', `${guard.code}: ${guard.reason}`);
    baseUrl = guard.baseUrl.replace(/\/+$/, '');
  }

  // SSRF / protocol safety check
  if (isLocalPreset && !isLoopbackEndpoint(baseUrl)) {
    return {
      ok: false,
      providerId,
      baseUrl,
      model: params.model || '',
      reachable: false,
      models: [],
      toolCallingSupported: false,
      toolCallDetail: 'Blocked non-loopback endpoint for local provider',
      latencyMs: Date.now() - startedAt,
      error: `Local provider "${providerId}" must use a loopback URL (127.0.0.1 / localhost / ::1).`,
    };
  }
  // Cloud metadata endpoints never receive a provider key, whatever the provider.
  try {
    if (isMetadataEndpointHost(new URL(baseUrl).hostname)) {
      return refused(baseUrl, 'Blocked metadata endpoint', 'Provider endpoints must not target cloud metadata services.');
    }
  } catch {
    return refused('', 'Invalid base URL', 'Provider base URL is not a valid absolute URL.');
  }

  if (!isLocalPreset && !isLoopbackEndpoint(baseUrl) && !baseUrl.startsWith('https://')) {
    return {
      ok: false,
      providerId,
      baseUrl,
      model: params.model || '',
      reachable: false,
      models: [],
      toolCallingSupported: false,
      toolCallDetail: 'Remote providers require HTTPS',
      latencyMs: Date.now() - startedAt,
      error: 'Remote provider endpoints must use https://.',
    };
  }

  const isAnthropicWire = providerId === 'unsloth-local' || providerId === 'anthropic-compatible';
  const authScheme =
    params.authScheme ??
    (providerId === 'unsloth-local'
      ? 'bearer'
      : providerId === 'anthropic-compatible'
        ? 'x-api-key'
        : 'bearer');

  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (params.apiKey && authScheme !== 'none') {
    if (authScheme === 'x-api-key') headers['x-api-key'] = params.apiKey;
    else headers.authorization = `Bearer ${params.apiKey}`;
  }
  if (isAnthropicWire) headers['anthropic-version'] = '2023-06-01';

  // Step 1: discover models (non-fatal if gateway doesn't expose /models)
  const models: string[] = [];
  let reachable = false;
  try {
    const modelsUrl =
      providerId === 'ollama-local'
        ? `${baseUrl.replace(/\/v1$/, '')}/api/tags`
        : `${baseUrl}${baseUrl.endsWith('/v1') ? '/models' : '/v1/models'}`;
    const res = await fetchFn(modelsUrl, {
      method: 'GET',
      // Never follow a redirect with a provider key attached (custom headers such as
      // x-api-key survive cross-origin redirects in undici).
      redirect: 'error',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok) {
      reachable = true;
      const data = (await res.json()) as {
        data?: Array<{ id?: string }>;
        models?: Array<{ name?: string; id?: string }>;
      };
      for (const item of data.data ?? []) {
        if (item.id) models.push(item.id);
      }
      for (const item of data.models ?? []) {
        if (item.name || item.id) models.push(item.name || item.id || '');
      }
    }
  } catch {
    // Proceed to direct completion probe in case /models is disabled
  }

  const model = params.model?.trim() || models[0] || 'default';
  if (params.testToolCalling === false) {
    return {
      ok: reachable,
      providerId,
      baseUrl,
      model,
      reachable,
      models,
      toolCallingSupported: false,
      toolCallDetail: 'Skipped tool-calling probe',
      latencyMs: Date.now() - startedAt,
      ...(reachable ? {} : { error: `Could not reach ${baseUrl}` }),
    };
  }

  // Step 2: 1-turn synthetic tool-calling probe (`ping_tool`)
  try {
    if (isAnthropicWire) {
      const endpoint = baseUrl.endsWith('/v1') ? `${baseUrl}/messages` : `${baseUrl}/v1/messages`;
      const res = await fetchFn(endpoint, {
        method: 'POST',
        redirect: 'error',
        headers,
        body: JSON.stringify({
          model,
          max_tokens: 128,
          messages: [{ role: 'user', content: 'Call the ping_tool with value "ok".' }],
          tools: [
            {
              name: 'ping_tool',
              description: 'Verify tool-calling support',
              input_schema: {
                type: 'object',
                properties: { value: { type: 'string' } },
                required: ['value'],
              },
            },
          ],
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        return {
          ok: false,
          providerId,
          baseUrl,
          model,
          reachable,
          models,
          toolCallingSupported: false,
          toolCallDetail: `HTTP ${res.status}`,
          latencyMs: Date.now() - startedAt,
          error: `Provider returned HTTP ${res.status}: ${scrubSecretFromText(text, params.apiKey).slice(0, 200)}`,
        };
      }
      reachable = true;
      const body = (await res.json()) as { content?: Array<{ type?: string; name?: string }> };
      const toolUse = (body.content ?? []).find((b) => b.type === 'tool_use');
      return {
        ok: true,
        providerId,
        baseUrl,
        model,
        reachable: true,
        models,
        toolCallingSupported: Boolean(toolUse),
        toolCallDetail: toolUse
          ? `Verified native Anthropic tool_use (${toolUse.name ?? 'ping_tool'})`
          : 'Connected (model replied with text instead of tool_use — check model tool template)',
        latencyMs: Date.now() - startedAt,
      };
    }

    // OpenAI-compatible wire (Ollama, LM Studio, OpenAI)
    const endpoint = baseUrl.endsWith('/v1') ? `${baseUrl}/chat/completions` : `${baseUrl}/v1/chat/completions`;
    const res = await fetchFn(endpoint, {
      method: 'POST',
      redirect: 'error',
      headers,
      body: JSON.stringify({
        model,
        max_tokens: 128,
        messages: [{ role: 'user', content: 'Call the ping_tool with value "ok".' }],
        tools: [
          {
            type: 'function',
            function: {
              name: 'ping_tool',
              description: 'Verify tool-calling support',
              parameters: {
                type: 'object',
                properties: { value: { type: 'string' } },
                required: ['value'],
              },
            },
          },
        ],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return {
        ok: false,
        providerId,
        baseUrl,
        model,
        reachable,
        models,
        toolCallingSupported: false,
        toolCallDetail: `HTTP ${res.status}`,
        latencyMs: Date.now() - startedAt,
        error: `Provider returned HTTP ${res.status}: ${scrubSecretFromText(text, params.apiKey).slice(0, 200)}`,
      };
    }
    reachable = true;
    const body = (await res.json()) as {
      choices?: Array<{ message?: { tool_calls?: Array<{ function?: { name?: string } }> } }>;
    };
    const tc = body.choices?.[0]?.message?.tool_calls?.[0];
    return {
      ok: true,
      providerId,
      baseUrl,
      model,
      reachable: true,
      models,
      toolCallingSupported: Boolean(tc),
      toolCallDetail: tc
        ? `Verified OpenAI tool_calls (${tc.function?.name ?? 'ping_tool'})`
        : 'Connected (model replied with text instead of tool_calls — check model tool template)',
      latencyMs: Date.now() - startedAt,
    };
  } catch (err) {
    return {
      ok: false,
      providerId,
      baseUrl,
      model,
      reachable,
      models,
      toolCallingSupported: false,
      toolCallDetail: 'Connection probe failed',
      latencyMs: Date.now() - startedAt,
      error: scrubSecretFromText(err instanceof Error ? err.message : String(err), params.apiKey),
    };
  }
}

export interface RemoteLobbyBridgeProbeResult {
  ok: boolean;
  reachable: boolean;
  url: string;
  lobbyCount?: number;
  security: {
    allowRemoteExecution: boolean;
    requireSignedApprovals: boolean;
    recommendation: string;
  };
  error?: string;
}

/**
 * Probes an optional Remote Lobby URL (`/health` + `/api/v1/agent-lobby/discover`) and
 * returns explicit safety defaults before the user bridges localhost into Swarm Mode.
 */
export async function probeRemoteLobbyBridge(params: {
  url: string;
  env?: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}): Promise<RemoteLobbyBridgeProbeResult> {
  const env = params.env ?? process.env;
  const allowRemoteExecution = env.AGENT_OS_ALLOW_REMOTE_EXECUTION === '1';
  const requireSignedApprovals = env.AGENT_OS_REQUIRE_SIGNED_APPROVALS === '1';
  const security = {
    allowRemoteExecution,
    requireSignedApprovals,
    recommendation: requireSignedApprovals
      ? 'Signed operator approvals enabled (fail-closed).'
      : 'Keep AGENT_OS_ALLOW_REMOTE_EXECUTION=0 unless you trust the lobby, and enable AGENT_OS_REQUIRE_SIGNED_APPROVALS=1 for high-trust execution.',
  };

  const normalized = (params.url || '').trim().replace(/\/+$/, '');
  if (!normalized || (!normalized.startsWith('https://') && !isLoopbackEndpoint(normalized))) {
    return {
      ok: false,
      reachable: false,
      url: normalized,
      security,
      error: 'Remote lobby URL must use https:// (or loopback http:// for local testing).',
    };
  }

  const fetchFn = params.fetchFn ?? fetch;
  const timeoutMs = Math.max(1_000, Math.min(15_000, params.timeoutMs ?? 6_000));
  try {
    const healthRes = await fetchFn(`${normalized}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!healthRes.ok) {
      return {
        ok: false,
        reachable: false,
        url: normalized,
        security,
        error: `Remote lobby /health returned HTTP ${healthRes.status}.`,
      };
    }
    let lobbyCount: number | undefined;
    try {
      const discRes = await fetchFn(`${normalized}/api/v1/agent-lobby/discover`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (discRes.ok) {
        const disc = (await discRes.json()) as { lobbies?: unknown[] };
        if (Array.isArray(disc.lobbies)) lobbyCount = disc.lobbies.length;
      }
    } catch {
      // Optional discover endpoint
    }
    return {
      ok: true,
      reachable: true,
      url: normalized,
      lobbyCount,
      security,
    };
  } catch (err) {
    return {
      ok: false,
      reachable: false,
      url: normalized,
      security,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
