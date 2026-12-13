<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Accepted Control-Plane API Breaking Changes

Every breaking removal or rename in `api/openapi.yaml` or `api/asyncapi.yaml` MUST be documented here with its version, rationale, and migration path. Unlisted removals fail `npm run verify-api-contracts` in CI.

## Baseline (`v4.2.0` / Phase 31)
- Initial contract-first baseline established across OpenAPI 3.1 (`api/openapi.yaml`) and AsyncAPI 3.0 (`api/asyncapi.yaml`).
- Zero breaking changes accepted.
