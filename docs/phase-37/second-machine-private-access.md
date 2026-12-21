<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Second-Machine Private Access & Self-Hosted TLS Caller Origin (`v5.9.0` / Sprint `37.7.0`)

This guide covers deploying a stable, self-hosted TLS caller origin so a named colleague on a separate device can open a shared job form or call `POST /mcp/job-services` without exposing the owner's Panel, Forge, operator session, repository, training data, or model controls.

## Architecture Boundary

- **Management surface (owner only):** Panel (`127.0.0.1:<panelPort>`) and owner-authenticated lobby routes manage services, revisions, invitations, grants, rotation, pause/resume, rollback, and reconciliation.
- **Caller surface (separate origin):**
  - Default local-only option: `AGENT_OS_JOB_SERVICES_PORT=0` binds an ephemeral `127.0.0.1` listener (unchanged from `v5.6.0`).
  - Second-machine option: place a TLS-terminating reverse proxy (e.g., Caddy or nginx) with a stable DNS hostname in front of the caller-only listener and persist that `https://` origin via `POST /api/v1/job-services/caller-config` (or `POST /api/job-services/caller-config` on the local Panel).
- **Never exposed on the caller surface:** Panel HTML/APIs, Forge Studio, operator pairing endpoints, workspace files, raw API keys, training datasets, or owner-only lifecycle mutations (`404`).

## Setup (Operator)

1. Point a stable DNS record (e.g., `services.example.internal`) to the reverse proxy host with TLS 1.3 and automatic certificate renewal.
2. Set a stable loopback port, for example `AGENT_OS_JOB_SERVICES_PORT=8136`, and restart Panel. Preserve the public `Host` and `Origin`. Overwrite `X-Forwarded-Proto` with `https` at the TLS proxy. Disable request body and authorization logging. Proxy ONLY these caller routes to the loopback caller listener:
   - `GET /health`
   - `GET /` `/form.css` `/form.js`
   - `GET /api/v1/job-services/:serviceId`
   - `POST /api/v1/job-services/:serviceId/invoke`
   - `GET /api/v1/job-services/:serviceId/invocations`
   - `GET /api/v1/job-services/:serviceId/invocations/:invocationId`
   - `POST /api/v1/job-services/:serviceId/invitations/exchange`
   - `POST /mcp/job-services`
3. Check the public certificate and proxy target before enabling the caller origin. The confirmation is an operator attestation, not an automatic certificate check. Record the verified TLS caller origin in the runtime config:
   - `POST /api/job-services/caller-config` with `{ "callerOrigin": "https://services.example.internal", "tlsVerified": true, "renewalNote": "Caddy ACME 90d" }`.
4. Issue a scoped invitation (`tenantId`, `callerId`, `audience`, `actions`, `expiresAt`, `maxInvocations`). Share the one-time invitation code out of band — **never** embed bearer tokens or invitation codes in URL query strings (`?token=` is rejected with `403 TOKEN_QUERY_FORBIDDEN`).
5. Open the caller origin, enter service ID and audience, then redeem the code with the caller ID and select **Load form**. Save the returned grant securely. For MCP send `Authorization: Bearer <grant>` and `X-Agent-OS-Audience: <audience>` on every call. Alternatively the colleague exchanges the code via `POST /api/v1/job-services/:serviceId/invitations/exchange` with `{ "invitationCode": "...", "callerId": "...", "audience": "..." }` to receive a single revocable SHA-256-hashed bearer token (`jsvt_...`).

## Backup, Recovery & Rotation

- **State store:** Back up the SQLite WAL database (`job-services.sqlite` plus `-wal`/`-shm` via SQLite `.backup` or while stopped).
- **Lost grant store or execution binding:** Pause admissions (`POST .../pause`), revoke all active grants, reconcile any `reconciliation_required` invocations, and restore from verified backup before resuming.
- **Credential rotation:** `POST /api/v1/job-services/:serviceId/grants/:grantId/rotate` atomically revokes the prior token and issues a replacement; prior grants fail immediately (`403 SERVICE_ACCESS_REVOKED`), including cached result reads.

## Uninstall (Preserving Local Use)

1. Remove the reverse proxy vhost / DNS record and stop forwarding external traffic.
2. Optionally clear `AGENT_OS_JOB_SERVICES_PORT` and restart the Panel.
3. Existing local workspaces, Job Trials, Forge data, and local-only Panel workflows continue working unchanged.

## Acceptance Note (W14)

Automated loopback tests in `verify-phase37-job-services-sharing` verify invitation exchange, audience/expiry/quota enforcement, immediate revocation withholding, cross-caller isolation, query-token rejection, and same-key recovery. Physical two-machine TLS runs remain an independent engineering observation (`W14`).
