// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Hybrid Feast capability claims a relay (or a hosted agent) presents at `lobby-register`
 * (Sprint 37.4.0 / AC1). The claims are SELF-ASSERTED routing hints, and the lobby shows them as
 * such.
 *
 * Derivation (no guessing):
 *   - `tier`: the operator's explicit `--agent-tier` / `AGENT_OS_AGENT_TIER` (`frontier` | `local`).
 *     Otherwise `local` ONLY when the runtime is the API runtime on a local-only provider preset
 *     (Unsloth / Ollama / LM Studio). Otherwise no tier is sent: a model NAME never implies
 *     "frontier".
 *   - `roles`: `--agent-roles` / `AGENT_OS_AGENT_ROLES` (comma-separated lowercase slugs). Unset →
 *     no roles (the lobby then treats the agent as role-capable and says so).
 *   - `provider` / `model`: labels from the configured runtime. For the API runtime, the resolved
 *     provider preset id and model; otherwise the runtime id and the model override. Labels only,
 *     never a key.
 * Every value is validated with the lobby's own validator. An invalid value is dropped with a
 * warning instead of being sent, because a malformed claim makes the lobby refuse the
 * registration.
 */

import { validateLobbyAgentCapabilityClaims, type LobbyAgentCapabilityClaimsInput } from '@agent-os-protocol/protocol-core';

export const AGENT_TIER_ENV = 'AGENT_OS_AGENT_TIER' as const;
export const AGENT_ROLES_ENV = 'AGENT_OS_AGENT_ROLES' as const;

/** Provider presets that only ever run a model on this machine. */
export const LOCAL_ONLY_PROVIDER_IDS: ReadonlySet<string> = new Set(['unsloth-local', 'ollama-local', 'lmstudio-local', 'llamacpp-local']);

export interface DeriveCapabilityClaimsInput {
  env?: NodeJS.ProcessEnv;
  /** Runtime id the agent drives (`claude-cli` | `codex-cli` | `gemini-cli` | `api` | …). */
  runtimeId: string;
  /** Model override in effect, if any. */
  model?: string;
  /** For the API runtime: the provider preset resolved from env (id + model), if any. */
  apiProvider?: { id: string; model?: string };
  /** CLI flag overrides (take precedence over env). */
  tierFlag?: string;
  rolesFlag?: string;
  /** Include roles from flag/env (a multiplexed host sets this false: roles are per agent). */
  includeRoles?: boolean;
}

export interface DerivedCapabilityClaims {
  claims?: LobbyAgentCapabilityClaimsInput;
  /** Where the tier came from (for logs / tests). */
  tierSource: 'explicit' | 'local-provider-preset' | 'none';
  warnings: string[];
}

const ROLE_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function deriveAgentCapabilityClaims(input: DeriveCapabilityClaimsInput): DerivedCapabilityClaims {
  const env = input.env ?? process.env;
  const warnings: string[] = [];
  const claims: LobbyAgentCapabilityClaimsInput = {};
  let tierSource: DerivedCapabilityClaims['tierSource'] = 'none';

  const providerId = input.runtimeId === 'api' ? input.apiProvider?.id : undefined;
  const localPreset = Boolean(providerId && LOCAL_ONLY_PROVIDER_IDS.has(providerId));

  const rawTier = (input.tierFlag ?? env[AGENT_TIER_ENV] ?? '').trim().toLowerCase();
  if (rawTier) {
    if (rawTier === 'frontier' || rawTier === 'local') {
      claims.tier = rawTier;
      tierSource = 'explicit';
      if (rawTier === 'frontier' && localPreset) {
        warnings.push(`${AGENT_TIER_ENV}=frontier is set but the runtime uses the local-only preset '${providerId}'. The operator's explicit tier is sent as configured.`);
      }
    } else {
      warnings.push(`Ignoring ${AGENT_TIER_ENV}='${rawTier.slice(0, 32)}': expected 'frontier' or 'local'.`);
    }
  }
  if (!claims.tier && localPreset) {
    claims.tier = 'local';
    tierSource = 'local-provider-preset';
  }

  if (input.includeRoles !== false) {
    const rawRoles = input.rolesFlag ?? env[AGENT_ROLES_ENV] ?? '';
    const roles: string[] = [];
    for (const r of rawRoles.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean)) {
      if (!ROLE_RE.test(r)) {
        warnings.push(`Ignoring invalid role '${r.slice(0, 32)}' in ${AGENT_ROLES_ENV} (lowercase slugs only).`);
        continue;
      }
      if (!roles.includes(r)) roles.push(r);
    }
    if (roles.length > 32) {
      warnings.push(`${AGENT_ROLES_ENV} lists ${roles.length} roles; only the first 32 are sent.`);
      roles.length = 32;
    }
    if (roles.length) claims.roles = roles;
  }

  const provider = providerId ?? (input.runtimeId && input.runtimeId !== '—' ? input.runtimeId : undefined);
  const model = input.model?.trim() || (input.runtimeId === 'api' ? input.apiProvider?.model?.trim() : undefined);
  for (const [k, v] of [['provider', provider], ['model', model]] as const) {
    if (!v) continue;
    const check = validateLobbyAgentCapabilityClaims({ [k]: v });
    if (check.ok) claims[k] = v;
    else warnings.push(`Not sending capability_claims.${k}: '${v.slice(0, 40)}' is not a short label.`);
  }

  if (Object.keys(claims).length === 0) return { tierSource, warnings };
  const final = validateLobbyAgentCapabilityClaims(claims);
  if (!final.ok) {
    warnings.push(`Not sending capability_claims: ${final.error}`);
    return { tierSource, warnings };
  }
  return { claims, tierSource, warnings };
}
