// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Shared Forge error type (`@agent-os/forge`, Phase 37 — Sprint 37.2.0 / AO-37B).
 *
 * Lives in its own module so that every Forge module can throw it without creating
 * runtime import cycles. `permissions-and-lineage.ts` re-exports it for compatibility.
 */

export class ForgeError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status = 403,
  ) {
    super(message);
    this.name = 'ForgeError';
  }
}
