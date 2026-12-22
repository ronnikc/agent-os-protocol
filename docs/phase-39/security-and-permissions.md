<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 39 | Security, Authorization & Privacy Boundaries (`v6.2.0`)

[Phase overview](README.md) · [Architecture](architecture.md) · [Acceptance & Testing](acceptance-and-testing.md)

## 1. Authoritative Server-Side RBAC Matrix

**Core invariant:** Hiding controls in Guest or Member views is strictly a UX affordance and is **never** relied upon for security. Every route in `packages/lobby-server/src/server.ts` enforces role, room visibility, and membership server-side.

| Role | Public Room Read | Private Room Read | Create Task / Message | Approve / Stop All / Manage Team / API Keys | Admin / Platform Ops |
|---|---|---|---|---|---|
| **Signed-out Visitor** | Allowed (sanitized public fields only) | `401` / `404` | `401` | `401` | `401` |
| **Guest** | Allowed (read-only) | `403` / `404` | `403` | `403` | `403` |
| **Invited User (unaccepted)** | Allowed | `403` until invite explicitly accepted | `403` | `403` | `403` |
| **Member** | Allowed | Allowed (assigned rooms only) | Allowed (scoped) | `403` | `403` |
| **Owner** | Allowed | Allowed (owned rooms) | Allowed | Allowed (scoped to owned workspace) | `403` |
| **Platform Admin** | Allowed | Audited / scoped | Allowed | Allowed | Allowed (explicitly audited) |

## 2. Specific Controls Required in Phase 39

1. **Public Guest Data Minimization:** Public Lobby and Guest Panel responses must strip internal wallet addresses, session tokens, private workspace IDs, invitation tokens, API key metadata, and private task artifacts at the serializer boundary before sending JSON to the browser.
2. **Canonical Redirect & Open-Redirect Prevention:** The `308` redirect from `/panel` to `/panel/` must be strictly same-origin relative (`/panel/${search}`), rejecting protocol-relative (`//evil.example`) or absolute-host injection.
3. **Strict Asset MIME & CSP Enforcement:** Under `/panel/`, unknown asset extensions return `404 text/plain` with `X-Content-Type-Options: nosniff`; HTML document responses never serve as JavaScript or CSS. Strict CSP (`base-uri 'none'`, no third-party script/font origins) stays intact.
4. **Wallet Isolation & Browse-Only `$0`:** Hosted Lobby and Panel never request private keys, passphrases, or automatic spend grants. Any payment or approval flow delegates out-of-band to `wallet.agent-os-protocol.com` with explicit terms.
5. **Presenter Mode Redaction:** Presenter Mode renders strictly allowlisted public/approved fields. Private workspace notices, toasts, account banners, or local paths are suppressed while presenting.
6. **Secret-Free Diagnostics & Support References:** Stalled startup, offline, and expired-access recovery screens emit non-sensitive error codes only (zero tokens, passphrases, payment payloads, or invite URLs).
