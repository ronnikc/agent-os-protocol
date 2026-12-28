// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * `@agent-os/local-sandbox` — Tiered Local Sandbox Engine.
 *
 * - Tier 1 (Default, zero deps): Non-Git snapshot isolation + visual diff/apply/undo +
 *   OS-native confinement (macOS Seatbelt, Linux bwrap, Windows Job/env scrub) +
 *   credential-free egress proxy.
 * - Tier 2 (Opt-In Strict): Auto-detected rootless Docker / Podman / OrbStack container driver.
 */

export * from './snapshot-workspace.js';
export * from './os-sandbox.js';
export * from './egress-proxy.js';
export * from './container-sandbox.js';
export * from './credential-proxy.js';
export * from './noca-adapter.js';
export * from './noca-backend.js';
export * from './net-guard.js';
export * from './windows-appcontainer.js';
export * from './cli-sandbox.js';
export * from './snapshot-pool.js';
export * from './paired-node-runner.js';
export * from './incremental-repo-indexer.js';
export * from './microsandbox-experiment.js';
export * from './reviewed-node-input.js';
export { measurePairedBaseline } from './paired-node-container.js';
