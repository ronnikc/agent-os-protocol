// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Hybrid Local↔Cloud Model Tiering Router (`@agent-os/providers`).
 *
 * Routes routine, low-complexity, or privacy-sensitive tasks to zero-cost local Ollama / LM Studio
 * models first, and escalates cleanly to cloud BYOK providers on high complexity or retries —
 * tracking estimated cloud spend saved.
 */

import { resolveModelForTier, type ModelTier } from '@agent-os-protocol/protocol-core';

export type HybridExecutionTier = 'local_fast' | 'cloud_standard' | 'cloud_frontier';

/** Local runtimes the tier router can select (loopback model servers). */
export type HybridLocalProviderId = 'ollama-local' | 'lmstudio-local' | 'unsloth-local' | 'llamacpp-local';

export interface HybridTierRequest {
  complexity: 'low' | 'medium' | 'high';
  privacySensitive?: boolean;
  retryCount?: number;
  localModelsAvailable: Array<{ provider: HybridLocalProviderId; model: string }>;
  cloudProvidersAvailable: string[];
  remainingDailyCloudBudgetUsd?: number;
  estimatedTokens?: number;
}

export interface HybridTierDecision {
  tier: HybridExecutionTier;
  providerId: string;
  model: string;
  isLocal: boolean;
  estimatedCloudSavingsUsd: number;
  reason: string;
}

export function estimateLocalSavingsUsd(tokensUsed: number, baselineCloudUsdPer1kTokens = 0.008): number {
  if (tokensUsed <= 0) return 0;
  return Math.round(((tokensUsed / 1000) * baselineCloudUsdPer1kTokens) * 100000) / 100000;
}

export class HybridModelTierRouter {
  public static selectTier(req: HybridTierRequest): HybridTierDecision {
    const hasLocal = req.localModelsAvailable.length > 0;
    const hasCloud = req.cloudProvidersAvailable.length > 0;
    const retries = Math.max(0, req.retryCount ?? 0);
    const estTokens = req.estimatedTokens ?? 1500;

    const pickLocal = (reason: string): HybridTierDecision => {
      const chosen = req.localModelsAvailable[0];
      return {
        tier: 'local_fast',
        providerId: chosen.provider,
        model: chosen.model,
        isLocal: true,
        estimatedCloudSavingsUsd: estimateLocalSavingsUsd(estTokens),
        reason,
      };
    };

    const pickCloud = (tier: 'cloud_standard' | 'cloud_frontier', reason: string): HybridTierDecision => {
      const providerId = req.cloudProvidersAvailable[0];
      const coreTier: ModelTier = tier === 'cloud_frontier' ? 'deep' : 'balanced';
      return {
        tier,
        providerId,
        model: resolveModelForTier(coreTier, providerId),
        isLocal: false,
        estimatedCloudSavingsUsd: 0,
        reason,
      };
    };

    // 1. Privacy-sensitive data stays local whenever a local model is available
    if (req.privacySensitive && hasLocal) {
      return pickLocal('privacy_sensitive_local_only');
    }

    // 2. Daily cloud budget exhausted -> automatically downgrade to zero-cost local AI
    if (req.remainingDailyCloudBudgetUsd != null && req.remainingDailyCloudBudgetUsd <= 0 && hasLocal) {
      return pickLocal('cloud_budget_exhausted_local_downgrade');
    }

    // 3. Routine/low-complexity first pass -> zero-cost local AI
    if (req.complexity === 'low' && retries === 0 && hasLocal) {
      return pickLocal('low_complexity_local_first');
    }

    // 4. High complexity or stall/retry escalation -> cloud frontier when available
    if ((req.complexity === 'high' || retries >= 2) && hasCloud) {
      return pickCloud('cloud_frontier', retries >= 2 ? `escalated_after_${retries}_retries` : 'high_complexity_cloud_frontier');
    }

    // 5. Medium complexity -> cloud standard when available, otherwise local fallback
    if (hasCloud) {
      return pickCloud('cloud_standard', retries > 0 ? 'retry_escalated_to_cloud_standard' : 'medium_complexity_cloud_standard');
    }

    if (hasLocal) {
      return pickLocal('offline_local_only_fallback');
    }

    throw new Error('No local or cloud model providers are configured or available.');
  }
}
