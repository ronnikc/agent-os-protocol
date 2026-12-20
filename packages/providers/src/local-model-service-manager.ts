// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Local Model Service Manager (`@agent-os/providers`, Phase 21 — Sprint 21.4.0 / AO-21E).
 *
 * Manages health probes, start/stop lifecycle hooks, strict loopback-only SSRF guards
 * (`LOCAL_MODEL_LOOPBACK_ONLY`), and explicit VRAM / memory ceiling enforcement
 * (`LOCAL_MODEL_MEMORY_EXCEEDED`) across Ollama, LM Studio, Unsloth Desktop, and
 * local OpenAI-compatible GPU inference servers.
 */

export const LOCAL_MODEL_LOOPBACK_ONLY_CODE = 'LOCAL_MODEL_LOOPBACK_ONLY' as const;
export const LOCAL_MODEL_MEMORY_EXCEEDED_CODE = 'LOCAL_MODEL_MEMORY_EXCEEDED' as const;

export type LocalModelBackendKind =
  | 'ollama'
  | 'lmstudio'
  | 'unsloth-desktop'
  | 'openai-compatible-local';

export type LocalModelServiceState = 'stopped' | 'running' | 'unhealthy' | 'unknown';

export interface LocalModelServiceConfig {
  id: string;
  label: string;
  backend: LocalModelBackendKind;
  baseUrl: string;
  healthPath: string;
  estimatedVramMb: number;
  defaultModel?: string;
}

export interface LocalModelProbeResult {
  healthy: boolean;
  latencyMs: number;
  models: string[];
  error?: string;
}

export interface LocalModelServiceStatus {
  id: string;
  label: string;
  backend: LocalModelBackendKind;
  baseUrl: string;
  healthUrl: string;
  estimatedVramMb: number;
  state: LocalModelServiceState;
  models: string[];
  lastCheckedAt?: string;
  lastLatencyMs?: number;
  lastError?: string;
}

export interface LocalModelActionResult {
  ok: boolean;
  code?: typeof LOCAL_MODEL_LOOPBACK_ONLY_CODE | typeof LOCAL_MODEL_MEMORY_EXCEEDED_CODE | 'SERVICE_NOT_FOUND';
  reason?: string;
  service?: LocalModelServiceStatus;
  allocatedVramMb: number;
  maxVramMb: number;
  /**
   * True only when a start/stop lifecycle hook actually started or stopped a process. Without hooks
   * `startService` / `stopService` are VRAM book-keeping for an externally run server: they neither
   * spawn nor kill anything (use `ManagedModelServerSupervisor` for Panel-spawned servers).
   */
  processManaged?: boolean;
}

export interface LocalModelManagerSummary {
  loopbackOnlyEnforced: true;
  maxVramMb: number;
  allocatedVramMb: number;
  availableVramMb: number;
  runningCount: number;
  services: LocalModelServiceStatus[];
}

export type LocalModelProbeFn = (healthUrl: string) => Promise<LocalModelProbeResult>;
export type LocalModelLifecycleHook = (service: LocalModelServiceConfig) => Promise<void> | void;

export const DEFAULT_LOCAL_MODEL_SERVICES: readonly LocalModelServiceConfig[] = [
  {
    id: 'ollama',
    label: 'Ollama Local Runtime',
    backend: 'ollama',
    baseUrl: 'http://127.0.0.1:11434',
    healthPath: '/api/tags',
    estimatedVramMb: 4096,
    defaultModel: 'qwen2.5-coder:7b',
  },
  {
    id: 'lmstudio',
    label: 'LM Studio Local Server',
    backend: 'lmstudio',
    baseUrl: 'http://127.0.0.1:1234',
    healthPath: '/v1/models',
    estimatedVramMb: 6144,
    defaultModel: 'local-model',
  },
  {
    id: 'unsloth-desktop',
    label: 'Unsloth Desktop Inference',
    backend: 'unsloth-desktop',
    baseUrl: 'http://127.0.0.1:8888',
    healthPath: '/v1/models',
    estimatedVramMb: 8192,
    defaultModel: 'unsloth-local',
  },
  {
    id: 'local-gpu-openai',
    label: 'Local OpenAI-Compatible GPU Server',
    backend: 'openai-compatible-local',
    baseUrl: 'http://127.0.0.1:8000',
    healthPath: '/v1/models',
    estimatedVramMb: 8192,
  },
];

const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export class LocalModelGuardError extends Error {
  public readonly code:
    | typeof LOCAL_MODEL_LOOPBACK_ONLY_CODE
    | typeof LOCAL_MODEL_MEMORY_EXCEEDED_CODE;

  constructor(
    code: typeof LOCAL_MODEL_LOOPBACK_ONLY_CODE | typeof LOCAL_MODEL_MEMORY_EXCEEDED_CODE,
    message: string,
  ) {
    super(message);
    this.name = 'LocalModelGuardError';
    this.code = code;
  }
}

/**
 * Strictly validates that a local model endpoint resolves only to loopback
 * (`127.0.0.1`, `localhost`, or `::1`), preventing SSRF to cloud metadata or LAN hosts.
 */
export function assertLoopbackModelUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new LocalModelGuardError(
      LOCAL_MODEL_LOOPBACK_ONLY_CODE,
      `Invalid local model URL: ${rawUrl}`,
    );
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new LocalModelGuardError(
      LOCAL_MODEL_LOOPBACK_ONLY_CODE,
      `Disallowed protocol '${parsed.protocol}' for local model endpoint (only http/https loopback permitted).`,
    );
  }

  if (parsed.username || parsed.password) {
    throw new LocalModelGuardError(
      LOCAL_MODEL_LOOPBACK_ONLY_CODE,
      'Embedded credentials in local model URL are forbidden.',
    );
  }

  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_LOOPBACK_HOSTS.has(host)) {
    throw new LocalModelGuardError(
      LOCAL_MODEL_LOOPBACK_ONLY_CODE,
      `Non-loopback host '${parsed.hostname}' blocked by LocalModelServiceManager SSRF guard.`,
    );
  }

  return parsed;
}

async function defaultLoopbackProbe(healthUrl: string): Promise<LocalModelProbeResult> {
  assertLoopbackModelUrl(healthUrl);
  const t0 = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1200);
  try {
    const resp = await fetch(healthUrl, {
      method: 'GET',
      signal: controller.signal,
      headers: { Accept: 'application/json' },
      // Never follow redirects: a loopback endpoint could otherwise bounce the probe to a
      // LAN/metadata host after the loopback check passed (SSRF). A 3xx is "not ready".
      redirect: 'manual',
    });
    const latencyMs = Date.now() - t0;
    if (resp.type === 'opaqueredirect' || resp.status === 0 || (resp.status >= 300 && resp.status < 400)) {
      await resp.body?.cancel().catch(() => undefined);
      return {
        healthy: false,
        latencyMs,
        models: [],
        error: `Redirect (HTTP ${resp.status}) refused by loopback-only probe.`,
      };
    }
    if (!resp.ok) {
      return { healthy: false, latencyMs, models: [], error: `HTTP ${resp.status}` };
    }
    const body = (await resp.json().catch(() => ({}))) as {
      models?: Array<{ name?: string; id?: string }>;
      data?: Array<{ id?: string }>;
    };
    const models = [
      ...(Array.isArray(body.models) ? body.models.map((m) => String(m.name ?? m.id ?? '')).filter(Boolean) : []),
      ...(Array.isArray(body.data) ? body.data.map((m) => String(m.id ?? '')).filter(Boolean) : []),
    ];
    return { healthy: true, latencyMs, models };
  } catch (err) {
    return {
      healthy: false,
      latencyMs: Date.now() - t0,
      models: [],
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export interface LocalModelServiceManagerOptions {
  maxVramMb?: number;
  services?: readonly LocalModelServiceConfig[];
  probeFn?: LocalModelProbeFn;
  startHook?: LocalModelLifecycleHook;
  stopHook?: LocalModelLifecycleHook;
}

export class LocalModelServiceManager {
  public readonly maxVramMb: number;
  private readonly probeFn: LocalModelProbeFn;
  private readonly startHook?: LocalModelLifecycleHook;
  private readonly stopHook?: LocalModelLifecycleHook;
  private readonly configs = new Map<string, LocalModelServiceConfig>();
  private readonly runtimeState = new Map<
    string,
    {
      state: LocalModelServiceState;
      models: string[];
      lastCheckedAt?: string;
      lastLatencyMs?: number;
      lastError?: string;
      allocatedVramMb: number;
    }
  >();

  constructor(options: LocalModelServiceManagerOptions = {}) {
    this.maxVramMb = Math.max(512, Number(options.maxVramMb ?? 12_288));
    this.probeFn = options.probeFn ?? defaultLoopbackProbe;
    this.startHook = options.startHook;
    this.stopHook = options.stopHook;

    const initial = options.services ?? DEFAULT_LOCAL_MODEL_SERVICES;
    for (const svc of initial) {
      this.registerService(svc);
    }
  }

  public registerService(config: LocalModelServiceConfig): LocalModelServiceStatus {
    assertLoopbackModelUrl(config.baseUrl);
    const normalizedPath = config.healthPath.startsWith('/')
      ? config.healthPath
      : `/${config.healthPath}`;
    const clean: LocalModelServiceConfig = {
      ...config,
      baseUrl: config.baseUrl.replace(/\/+$/, ''),
      healthPath: normalizedPath,
      estimatedVramMb: Math.max(0, Math.round(config.estimatedVramMb)),
    };
    assertLoopbackModelUrl(`${clean.baseUrl}${clean.healthPath}`);
    this.configs.set(clean.id, clean);
    if (!this.runtimeState.has(clean.id)) {
      this.runtimeState.set(clean.id, {
        state: 'stopped',
        models: clean.defaultModel ? [clean.defaultModel] : [],
        allocatedVramMb: 0,
      });
    }
    return this.getServiceStatus(clean.id)!;
  }

  public getAllocatedVramMb(): number {
    let total = 0;
    for (const st of this.runtimeState.values()) {
      if (st.state === 'running') {
        total += st.allocatedVramMb;
      }
    }
    return total;
  }

  public getServiceStatus(serviceId: string): LocalModelServiceStatus | null {
    const cfg = this.configs.get(serviceId);
    if (!cfg) return null;
    const st = this.runtimeState.get(serviceId) ?? {
      state: 'unknown' as LocalModelServiceState,
      models: [],
      allocatedVramMb: 0,
    };
    return {
      id: cfg.id,
      label: cfg.label,
      backend: cfg.backend,
      baseUrl: cfg.baseUrl,
      healthUrl: `${cfg.baseUrl}${cfg.healthPath}`,
      estimatedVramMb: cfg.estimatedVramMb,
      state: st.state,
      models: [...st.models],
      ...(st.lastCheckedAt ? { lastCheckedAt: st.lastCheckedAt } : {}),
      ...(st.lastLatencyMs !== undefined ? { lastLatencyMs: st.lastLatencyMs } : {}),
      ...(st.lastError ? { lastError: st.lastError } : {}),
    };
  }

  public listServices(): LocalModelServiceStatus[] {
    return Array.from(this.configs.keys())
      .map((id) => this.getServiceStatus(id)!)
      .filter(Boolean);
  }

  public getSummary(): LocalModelManagerSummary {
    const services = this.listServices();
    const allocatedVramMb = this.getAllocatedVramMb();
    return {
      loopbackOnlyEnforced: true,
      maxVramMb: this.maxVramMb,
      allocatedVramMb,
      availableVramMb: Math.max(0, this.maxVramMb - allocatedVramMb),
      runningCount: services.filter((s) => s.state === 'running').length,
      services,
    };
  }

  public async probeHealth(serviceId: string): Promise<LocalModelActionResult> {
    const cfg = this.configs.get(serviceId);
    if (!cfg) {
      return {
        ok: false,
        code: 'SERVICE_NOT_FOUND',
        reason: `Unknown local model service: ${serviceId}`,
        allocatedVramMb: this.getAllocatedVramMb(),
        maxVramMb: this.maxVramMb,
      };
    }

    const healthUrl = `${cfg.baseUrl}${cfg.healthPath}`;
    try {
      assertLoopbackModelUrl(healthUrl);
    } catch (err) {
      return {
        ok: false,
        code: LOCAL_MODEL_LOOPBACK_ONLY_CODE,
        reason: err instanceof Error ? err.message : String(err),
        allocatedVramMb: this.getAllocatedVramMb(),
        maxVramMb: this.maxVramMb,
      };
    }

    const res = await this.probeFn(healthUrl);
    const prev = this.runtimeState.get(serviceId)!;
    this.runtimeState.set(serviceId, {
      state: res.healthy ? 'running' : prev.state === 'running' ? 'unhealthy' : 'stopped',
      models: res.models.length > 0 ? res.models : prev.models,
      lastCheckedAt: new Date().toISOString(),
      lastLatencyMs: res.latencyMs,
      lastError: res.error,
      allocatedVramMb: res.healthy ? Math.max(prev.allocatedVramMb, cfg.estimatedVramMb) : 0,
    });

    return {
      ok: res.healthy,
      service: this.getServiceStatus(serviceId)!,
      ...(res.error ? { reason: res.error } : {}),
      allocatedVramMb: this.getAllocatedVramMb(),
      maxVramMb: this.maxVramMb,
    };
  }

  public async startService(
    serviceId: string,
    options: { requestedVramMb?: number } = {},
  ): Promise<LocalModelActionResult> {
    const cfg = this.configs.get(serviceId);
    if (!cfg) {
      return {
        ok: false,
        code: 'SERVICE_NOT_FOUND',
        reason: `Unknown local model service: ${serviceId}`,
        allocatedVramMb: this.getAllocatedVramMb(),
        maxVramMb: this.maxVramMb,
      };
    }

    try {
      assertLoopbackModelUrl(cfg.baseUrl);
    } catch (err) {
      return {
        ok: false,
        code: LOCAL_MODEL_LOOPBACK_ONLY_CODE,
        reason: err instanceof Error ? err.message : String(err),
        allocatedVramMb: this.getAllocatedVramMb(),
        maxVramMb: this.maxVramMb,
      };
    }

    const currentState = this.runtimeState.get(serviceId)!;
    const neededVramMb = Math.max(0, Math.round(options.requestedVramMb ?? cfg.estimatedVramMb));
    const currentAllocated = this.getAllocatedVramMb() - (currentState.state === 'running' ? currentState.allocatedVramMb : 0);

    if (currentAllocated + neededVramMb > this.maxVramMb) {
      return {
        ok: false,
        code: LOCAL_MODEL_MEMORY_EXCEEDED_CODE,
        reason: `Starting '${serviceId}' requires ${neededVramMb} MB VRAM, pushing total to ${currentAllocated + neededVramMb} MB (cap: ${this.maxVramMb} MB).`,
        service: this.getServiceStatus(serviceId)!,
        allocatedVramMb: this.getAllocatedVramMb(),
        maxVramMb: this.maxVramMb,
      };
    }

    if (this.startHook) {
      await this.startHook(cfg);
    }

    this.runtimeState.set(serviceId, {
      ...currentState,
      state: 'running',
      lastCheckedAt: new Date().toISOString(),
      lastError: undefined,
      allocatedVramMb: neededVramMb,
    });

    return {
      ok: true,
      processManaged: Boolean(this.startHook),
      service: this.getServiceStatus(serviceId)!,
      allocatedVramMb: this.getAllocatedVramMb(),
      maxVramMb: this.maxVramMb,
    };
  }

  public async stopService(serviceId: string): Promise<LocalModelActionResult> {
    const cfg = this.configs.get(serviceId);
    if (!cfg) {
      return {
        ok: false,
        code: 'SERVICE_NOT_FOUND',
        reason: `Unknown local model service: ${serviceId}`,
        allocatedVramMb: this.getAllocatedVramMb(),
        maxVramMb: this.maxVramMb,
      };
    }

    if (this.stopHook) {
      await this.stopHook(cfg);
    }

    const prev = this.runtimeState.get(serviceId)!;
    this.runtimeState.set(serviceId, {
      ...prev,
      state: 'stopped',
      lastCheckedAt: new Date().toISOString(),
      allocatedVramMb: 0,
    });

    return {
      ok: true,
      processManaged: Boolean(this.stopHook),
      service: this.getServiceStatus(serviceId)!,
      allocatedVramMb: this.getAllocatedVramMb(),
      maxVramMb: this.maxVramMb,
    };
  }
}
