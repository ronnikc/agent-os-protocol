// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 40 Sprint 40.0.2 — Unified Desktop Settings View.
 *
 * Covers:
 * - Appearance & Accessibility (System/Dark/Light, High Contrast, Large Type, Reduced Motion)
 * - Expert Starting Workspace Preference (Home, Work, Advanced -> Worktree review, etc.)
 * - Real OS Native Controls (Windows System tray / macOS Menu bar / Linux Status menu + trayless fallback)
 * - Profile Upgrade & Recovery controls (Check copy, Restore snapshot, Export sanitized diagnostics)
 */

import { nativeDesktop } from '../lib/native-desktop';
import { useState } from 'react';
import { Monitor, RefreshCw, ShieldCheck } from 'lucide-react';
import type { DesktopPreferences, DesktopWorkspaceId } from '../api';
import { HarnessMigratePanel } from './HarnessMigratePanel';

export interface SettingsViewProps {
  preferences: DesktopPreferences;
  saving: boolean;
  onSavePreferences: (next: Partial<DesktopPreferences>) => Promise<void>;
  workPaused: boolean;
  onPauseAllWork: () => void;
  onEmergencyStop: () => void;
}

const WORKSPACE_OPTIONS: Array<{ id: DesktopWorkspaceId; label: string }> = [
  { id: 'home', label: 'Home (Guided overview)' },
  { id: 'work', label: 'Work (Task board & history)' },
  { id: 'advanced', label: 'Advanced → Worktree review (Expert default)' },
  { id: 'agents', label: 'My Agents' },
  { id: 'learning', label: 'Learning Studio' },
  { id: 'services', label: 'My Services' },
  { id: 'wallet', label: 'Wallet' },
  { id: 'approvals', label: 'Approvals' },
];

function detectOsCopy(): { osLabel: string; menuName: string; closeNote: string; fallbackNote: string } {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent.toLowerCase() : '';
  if (ua.includes('mac')) {
    return {
      osLabel: 'macOS',
      menuName: 'Menu bar',
      closeNote: 'Cmd+W closes the window while explaining what continues in the background; Cmd+Q respects in-flight work and locks wallet authority.',
      fallbackNote: 'Launch at login is off by default.',
    };
  }
  if (ua.includes('win')) {
    return {
      osLabel: 'Windows',
      menuName: 'System tray',
      closeNote: 'Closing the window locks signing authority; Quit respects in-flight work.',
      fallbackNote: 'Launch at login is off by default. Every tray action is also available here via keyboard.',
    };
  }
  return {
    osLabel: 'Linux',
    menuName: 'Status menu',
    closeNote: 'Closing the window explains what continues; Quit respects in-flight work.',
    fallbackNote: 'If the desktop has no status menu, use the same actions from Settings.',
  };
}

export function SettingsView({
  preferences,
  saving,
  onSavePreferences,
  workPaused,
  onPauseAllWork,
  onEmergencyStop,
}: SettingsViewProps) {
  const [diagStatus, setDiagStatus] = useState<string | null>(null);
  const osInfo = detectOsCopy();

  return (
    <div className="space-y-5" data-testid="desktop-settings-view">
      {/* Appearance & Accessibility */}
      <section className="wb-panel rounded-xl border p-5">
        <h2 className="text-base font-semibold">Appearance &amp; Accessibility</h2>
        <p className="wb-muted mt-1 text-xs">
          Themes and readability controls apply immediately and persist locally across restarts.
        </p>

        <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
          <label className="flex flex-col gap-1.5 text-xs">
            <span className="wb-muted font-medium">Theme</span>
            <select
              className="wb-input min-h-[44px]"
              disabled={saving}
              value={preferences.theme}
              onChange={(e) =>
                void onSavePreferences({ theme: e.target.value as DesktopPreferences['theme'] })
              }
            >
              <option value="system">System default</option>
              <option value="dark">Dark (Oceanic Slate)</option>
              <option value="light">Light (WCAG AA High Legibility)</option>
            </select>
          </label>

          <label className="flex flex-col gap-1.5 text-xs">
            <span className="wb-muted font-medium">Preferred starting workspace</span>
            <select
              className="wb-input min-h-[44px]"
              disabled={saving}
              value={preferences.preferredStartWorkspace}
              onChange={(e) =>
                void onSavePreferences({ preferredStartWorkspace: e.target.value as DesktopWorkspaceId })
              }
            >
              {WORKSPACE_OPTIONS.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-2 sm:grid-cols-3">
          <label className="wb-panel-alt flex min-h-[44px] cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-xs">
            <input
              type="checkbox"
              checked={preferences.highContrast}
              disabled={saving}
              onChange={(e) => void onSavePreferences({ highContrast: e.target.checked })}
            />
            <span>High contrast borders</span>
          </label>
          <label className="wb-panel-alt flex min-h-[44px] cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-xs">
            <input
              type="checkbox"
              checked={preferences.largeType}
              disabled={saving}
              onChange={(e) => void onSavePreferences({ largeType: e.target.checked })}
            />
            <span>Large type scale</span>
          </label>
          <label className="wb-panel-alt flex min-h-[44px] cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-xs">
            <input
              type="checkbox"
              checked={preferences.reducedMotion}
              disabled={saving}
              onChange={(e) => void onSavePreferences({ reducedMotion: e.target.checked })}
            />
            <span>Reduced motion</span>
          </label>
        </div>
      </section>

      {/* OS Native Controls & Trayless Fallback */}
      <section className="wb-panel rounded-xl border p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="flex items-center gap-2 text-sm font-semibold">
            <Monitor size={15} style={{ color: 'var(--wb-accent)' }} aria-hidden="true" />
            {osInfo.osLabel} · {osInfo.menuName} Controls
          </h3>
          <span className="wb-badge">Launch at login: Off by default</span>
        </div>
        <p className="wb-muted mt-2 text-xs leading-relaxed">{osInfo.fallbackNote}</p>
        <p className="wb-muted mt-1 text-xs leading-relaxed">{osInfo.closeNote}</p>
        <div className="mt-3 flex flex-wrap gap-2">
          <button type="button" className="wb-btn min-h-[44px]" onClick={onPauseAllWork}>
            {workPaused ? 'Resume local jobs' : 'Pause local jobs'}
          </button>
          <button
            type="button"
            className="wb-btn min-h-[44px]"
            style={{ borderColor: 'var(--wb-danger)', color: 'var(--wb-danger)' }}
            onClick={onEmergencyStop}
          >
            Emergency stop
          </button>
        </div>
      </section>

      {/* Profile Migration & DESK-03 Recovery */}
      <section className="wb-panel rounded-xl border p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="flex items-center gap-2 text-sm font-semibold">
            <ShieldCheck size={15} style={{ color: 'var(--wb-success)' }} aria-hidden="true" />
            Recovery &amp; Upgrade Snapshots
          </h3>
        </div>
        <p className="wb-muted mt-2 text-xs leading-relaxed">
          Verify your backup before upgrading. The native diagnostics file contains startup status only.
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          <button
            type="button"
            className="wb-btn min-h-[44px]"
            onClick={async () => {
              try {
                const report = await nativeDesktop<Record<string, unknown>>('export_sanitized_diagnostics');
                const { schema, reference, platform, sidecarReady, retryCount, secretsIncluded } = report;
                if (schema !== 'agent-os-sanitized-diagnostics/v1' || reference !== 'DESK-03' ||
                    secretsIncluded !== false || typeof platform !== 'string' ||
                    typeof sidecarReady !== 'boolean' || typeof retryCount !== 'number') throw new Error();
                const file = JSON.stringify({ schema, reference, platform, sidecarReady, retryCount, secretsIncluded }, null, 2);
                const link = document.createElement('a');
                link.href = URL.createObjectURL(new Blob([file], { type: 'application/json' }));
                link.download = 'desktop-diagnostics.json';
                link.click();
                window.setTimeout(() => URL.revokeObjectURL(link.href), 1000);
                setDiagStatus('Download requested. ' + file);
              } catch {
                setDiagStatus('Native diagnostics unavailable. Open the installed desktop app to retry.');
              }
            }}
          >
            <RefreshCw size={13} aria-hidden="true" />
            Export sanitized diagnostics
          </button>
        </div>
        {diagStatus && (
          <p className="wb-panel-alt mt-3 rounded-lg border p-3 font-mono text-[11px]" role="status" aria-live="polite">
            {diagStatus}
          </p>
        )}
      </section>

      <HarnessMigratePanel />
    </div>
  );
}
