// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Configurable Multi-Wallet Signing Provider Preference & Surface Resolution
 * (`@agent-os-protocol/protocol-core`, Sprint 13.1.0 / AO-13B).
 *
 * Ensures users on Localhost/Desktop get instant 1-click in-app signing when they have
 * configured the Embedded Concordium Wallet or Device Passkey, while seamlessly falling
 * back to Chrome Browser Wallet (`/wallet-handoff` / `window.concordium`) whenever no
 * local wallet is set up (or whenever explicitly chosen), and defaulting natively to
 * Chrome Browser Wallet / Passkey / WalletConnect on Remote Lobbies.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type SigningProviderPreference =
  | 'auto'
  | 'embedded-wallet'
  | 'passkey'
  | 'chrome-wallet'
  | 'walletconnect';

export type ResolvedSigningProvider =
  | 'embedded-wallet'
  | 'passkey'
  | 'chrome-wallet'
  | 'walletconnect';

export type SigningSurface = 'desktop' | 'local-browser' | 'remote-lobby';

export const VALID_SIGNING_PROVIDER_PREFERENCES: readonly SigningProviderPreference[] = [
  'auto',
  'embedded-wallet',
  'passkey',
  'chrome-wallet',
  'walletconnect',
] as const;

export const SIGNING_PROVIDER_LABELS: Record<SigningProviderPreference, string> = {
  auto: 'Auto (Embedded if configured, else Chrome Wallet)',
  'embedded-wallet': 'Embedded Concordium Wallet (In-App)',
  passkey: 'Device Passkey (WebAuthn ES256)',
  'chrome-wallet': 'Chrome Browser Wallet (/wallet-handoff)',
  walletconnect: 'WalletConnect v2 (Concordium Mobile QR)',
};

export interface SigningProviderResolutionInput {
  preference: SigningProviderPreference;
  surface: SigningSurface;
  embeddedWalletReady: boolean;
  passkeyBound: boolean;
  walletConnectPaired?: boolean;
  chromeWalletAvailable?: boolean;
}

export interface SigningProviderResolutionResult {
  provider: ResolvedSigningProvider;
  fallbackToHandoff: boolean;
  reason: string;
}

export function isSigningProviderPreference(value: unknown): value is SigningProviderPreference {
  return (
    typeof value === 'string' &&
    (VALID_SIGNING_PROVIDER_PREFERENCES as readonly string[]).includes(value)
  );
}

/**
 * Resolves the effective cryptographic signing provider for a given surface and user preference.
 */
export function resolveEffectiveSigningProvider(
  input: SigningProviderResolutionInput,
): SigningProviderResolutionResult {
  const pref: SigningProviderPreference = isSigningProviderPreference(input.preference)
    ? input.preference
    : 'auto';

  // Remote / Hosted Lobby never assumes a localhost embedded vault exists
  if (input.surface === 'remote-lobby') {
    if (pref === 'chrome-wallet') {
      return {
        provider: 'chrome-wallet',
        fallbackToHandoff: false,
        reason: 'Explicit Chrome Browser Wallet selected on Remote Lobby.',
      };
    }
    if (pref === 'passkey') {
      return {
        provider: 'passkey',
        fallbackToHandoff: false,
        reason: 'Explicit Device Passkey selected on Remote Lobby.',
      };
    }
    if (pref === 'walletconnect') {
      return {
        provider: 'walletconnect',
        fallbackToHandoff: false,
        reason: 'Explicit WalletConnect v2 Mobile selected on Remote Lobby.',
      };
    }
    if (pref === 'embedded-wallet') {
      return {
        provider: 'chrome-wallet',
        fallbackToHandoff: false,
        reason: 'Local Embedded Wallet is unavailable on Remote Lobby; defaulting to Chrome Browser Wallet.',
      };
    }
    // Remote Lobby `auto` default: Chrome Browser Wallet -> Passkey -> WalletConnect
    if (input.chromeWalletAvailable !== false) {
      return {
        provider: 'chrome-wallet',
        fallbackToHandoff: false,
        reason: 'Remote Lobby default: Chrome Browser Wallet (window.concordium).',
      };
    }
    if (input.passkeyBound) {
      return {
        provider: 'passkey',
        fallbackToHandoff: false,
        reason: 'Remote Lobby auto: Device Passkey (Chrome extension not detected).',
      };
    }
    if (input.walletConnectPaired) {
      return {
        provider: 'walletconnect',
        fallbackToHandoff: false,
        reason: 'Remote Lobby auto: Paired WalletConnect v2 Mobile session.',
      };
    }
    return {
      provider: 'chrome-wallet',
      fallbackToHandoff: false,
      reason: 'Remote Lobby default: Chrome Browser Wallet.',
    };
  }

  // Local / Desktop surfaces
  if (pref === 'chrome-wallet') {
    return {
      provider: 'chrome-wallet',
      fallbackToHandoff: true,
      reason: 'Explicit Chrome Browser Wallet selected by user.',
    };
  }
  if (pref === 'embedded-wallet') {
    if (input.embeddedWalletReady) {
      return {
        provider: 'embedded-wallet',
        fallbackToHandoff: false,
        reason: 'Explicit Embedded Concordium Wallet ready for in-app signing.',
      };
    }
    return {
      provider: 'chrome-wallet',
      fallbackToHandoff: true,
      reason: 'Embedded Wallet is not initialized/unlocked; falling back to Chrome Browser Wallet handoff.',
    };
  }
  if (pref === 'passkey') {
    return {
      provider: 'passkey',
      fallbackToHandoff: false,
      reason: 'Explicit Device Passkey (WebAuthn ES256) selected.',
    };
  }
  if (pref === 'walletconnect') {
    return {
      provider: 'walletconnect',
      fallbackToHandoff: false,
      reason: 'Explicit WalletConnect v2 Mobile QR selected.',
    };
  }

  // Local / Desktop `auto` resolution:
  // Embedded Wallet (if configured & unlocked) -> Passkey -> WalletConnect -> Chrome Wallet handoff
  if (input.embeddedWalletReady) {
    return {
      provider: 'embedded-wallet',
      fallbackToHandoff: false,
      reason: 'Auto: Local Embedded Concordium Wallet is unlocked (in-app signing, zero browser tabs).',
    };
  }
  if (input.passkeyBound) {
    return {
      provider: 'passkey',
      fallbackToHandoff: false,
      reason: 'Auto: Bound Device Passkey available for in-app signing.',
    };
  }
  if (input.walletConnectPaired) {
    return {
      provider: 'walletconnect',
      fallbackToHandoff: false,
      reason: 'Auto: Paired WalletConnect v2 Mobile Wallet session active.',
    };
  }
  return {
    provider: 'chrome-wallet',
    fallbackToHandoff: true,
    reason: 'Auto: No local embedded wallet configured; falling back cleanly to Chrome Browser Wallet handoff.',
  };
}

export interface SigningPreferenceStoreRecord {
  schema: 'agent-os-signer-preference/v1';
  preference: SigningProviderPreference;
  updatedAt: string;
}

export function readSignerPreferenceFile(filePath?: string): SigningPreferenceStoreRecord {
  if (filePath && existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<SigningPreferenceStoreRecord>;
      if (isSigningProviderPreference(parsed.preference)) {
        return {
          schema: 'agent-os-signer-preference/v1',
          preference: parsed.preference,
          updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
        };
      }
    } catch {
      // Fall through to safe default
    }
  }
  return {
    schema: 'agent-os-signer-preference/v1',
    preference: 'auto',
    updatedAt: new Date().toISOString(),
  };
}

export function writeSignerPreferenceFile(
  filePath: string | undefined,
  preference: SigningProviderPreference,
): SigningPreferenceStoreRecord {
  if (!isSigningProviderPreference(preference)) {
    throw new Error(
      `Invalid signing provider preference "${String(preference)}". Allowed: ${VALID_SIGNING_PROVIDER_PREFERENCES.join(', ')}`,
    );
  }
  const record: SigningPreferenceStoreRecord = {
    schema: 'agent-os-signer-preference/v1',
    preference,
    updatedAt: new Date().toISOString(),
  };
  if (filePath) {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, JSON.stringify(record, null, 2) + '\n', 'utf8');
  }
  return record;
}
