<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Control-Plane API Contracts (`api/`)

- **`api/openapi.yaml`** — OpenAPI 3.1 specification for Panel `/api/ops/*`, Live Browser Takeover & Skill Recorder, Lobby `/health` & `/metrics`, MCP Streamable-HTTP `2025-03-26`, Google A2A, and AG-UI endpoints.
- **`api/asyncapi.yaml`** — AsyncAPI 3.0 specification for Lobby WebSocket, Panel SSE, `SwarmSessionRuntime` SSE, AG-UI SSE, and Browser Viewport streams.
- **`api/accepted-breaking-changes.md`** — Explicit ledger of any approved breaking contract changes.

Validate contracts locally or in CI:

```bash
npm run verify-api-contracts
```
