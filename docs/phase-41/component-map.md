<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 41 | Component Map to Root `DESIGN.md` (`v6.4.0`)

[Phase overview](README.md) · [Root Design System](../../DESIGN.md) · [Design Standard Migration](design-standard-migration.md)

| Surface / File | Existing / Planned Component | Root `DESIGN.md` Section | Reuse / Boundary Rule |
|---|---|---|---|
| `apps/website/shared/phase38-design-system.css` | Canonical semantic tokens (`--base`, `--paper`, `--mint`, `--head`, `--ice`, `--grey`, `--amber`, `--danger-ink`, `--focus-ring`, radii `21/18/13/12px`) | `Visual language`, `Color and shape`, `Type and spacing` | Single CSS token source shared with `apps/wallet-signer/public/design-system.css` (byte-synced in CI) |
| `apps/website/shared/surface-shell.js` | Shared header, navigation, context column, safe `textContent` DOM helpers | `Layout and navigation`, `Components and behavior` | Extended for 11-item public website nav, `320px` GitHub visibility, skip link, and `Site menu` dialog; zero `innerHTML` shortcuts |
| `apps/website/` public templates | Homepage hero (`142`/`142`/`31` + `Clone and deploy`), 4-agent team showcase, Features/Visual tour, Quickstart copy blocks, Catalog (`315` generated pages), Trust/Verify tabs, Download platform chooser, News (`53` archived articles) | `Layout and navigation`, `Components and behavior`, `States and recovery` | Native `<a href>` links work without JS; real addressable URLs; zero single-file lab bundle shipped |
| `apps/lobby-web/` & `packages/lobby-server/` (`6.2.0`) | Public Lobby, Guest Panel, 5-chapter Presenter Mode, 6 recovery states | `States and recovery`, `High-consequence interactions` (`Presenter Mode`) | Reused directly on `lobby.agent-os-protocol.com` — never duplicated inside `apps/website/` |
| `apps/website/{launch,services,marketplace}/` (`6.1.0`) | Guided agent creation, free preview vs checkout review, Marketplace discovery & Orders recovery | `High-consequence interactions` (`Identity and payments`, `Services`) | Reused directly; consistent `Browse only · $0` badge and safe cross-surface return paths |
| `apps/wallet-signer/` (`6.1.0`) | Isolated non-custodial Concordium payer vault & signing prompts | `High-consequence interactions` (`Identity and payments`) | Strict separate origin (`wallet.agent-os-protocol.com`) with zero third-party CDNs and strict CSP |
| `apps/desktop/` & `apps/workbench-ui/` (`6.3.0`) | Unified 11-workspace desktop app, compact tray wallet, `DESK-03` repair | `Layout and navigation`, `High-consequence interactions` (`Agents and learning`) | Website `/download/` reflects exact verified `6.3.0` desktop requirements and signing disclosures |
