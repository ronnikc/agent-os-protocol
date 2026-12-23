// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

// Only a native WebView with the existing Tauri permissions can answer these calls.
// In an ordinary browser (or a restricted WebView) no state is inferred.
type Command = 'get_wallet_mode_status' | 'list_wallet_history' | 'open_wallet_review' | 'export_sanitized_diagnostics';
export async function nativeDesktop<T>(command: Command, args?: Record<string, unknown>): Promise<T> {
  type Invoke = <V>(command: string, args?: Record<string, unknown>) => Promise<V>;
  const host = window as Window & { __TAURI__?: { core?: {invoke?: Invoke} }; __TAURI_INTERNALS__?: { invoke?: Invoke } };
  const invoke = host.__TAURI__?.core?.invoke ?? host.__TAURI_INTERNALS__?.invoke;
  if (!invoke) throw new Error('Native desktop unavailable');
  return invoke<T>(command, args);
}
