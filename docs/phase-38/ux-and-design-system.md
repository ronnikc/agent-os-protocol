<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 38 | UX & Shared Design System

[Phase overview](README.md) · [Architecture](architecture.md) · [Acceptance & Testing](acceptance-and-testing.md) · [Permanent UX Standard](../ux-standard.md) · [Root Design System](../../DESIGN.md)

The interactive **Experience Lab** prototype (`Agent OS Protocol • Product walkthrough`) is the authoritative UX and visual reference for Phase 38, governed by the repository-wide [Permanent UX Standard](../ux-standard.md) (Progressive Disclosure, Confidence Before Commitment, Recovery by Design) and root [`DESIGN.md`](../../DESIGN.md). Production implementations replace simulated states with real wallet, storefront, recovery, and desktop logic while preserving visual simplicity, calm hierarchy, and responsive ergonomics.

## 1. Design Tokens

| Token | Value | Role |
|---|---|---|
| `--base` | `#080f1d` | Page background canvas |
| `--paper` | `#101e31` | Elevated primary surface |
| `--header-bg` | `#0b1525` | Top navigation bar |
| `--panel-bg` | `linear-gradient(130deg,#13263c,#101b2e)` | Primary card (`border: 1px solid #30445c`, `radius: 21px`, `padding: 26px`) |
| `--inside` | `#0a1424` | Nested info box / disclosure (`border: 1px solid var(--edge)`, `radius: 13px`) |
| `--aside-bg` | `#0c1829` | Context sidebar (`radius: 18px`) |
| `--edge` | `#263952` | Hairline divider and nested border |
| `--mint` | `#4ce4cd` | Primary CTA fill (`#052026` ink), eyebrow, active nav indicator (`3px` bottom border) |
| `--mint-hover` | `#8cf5e4` | Hover state for primary CTAs |
| `--head` | `#f3f7ff` | Headings and primary emphasis |
| `--ice` | `#c8d9ed` | Body copy |
| `--grey` | `#a4b9d2` | Secondary / supporting copy |
| `--purple` | `#bcb1ff` | Secondary identity / agent metadata accent |
| `--amber` | `#ffd18a` | Caution / hold / locked status (`.hold` bg `#2e281f`, border `#5c4931`) |
| `--focus-ring` | `3px solid #83d4ff` | Keyboard focus ring (`outline-offset: 4px`) |

## 2. Typography & Spacing

- **Font stack:** `Inter, system-ui, -apple-system, Segoe UI, sans-serif` (weights `400`, `700`). Zero third-party font CDNs inside the isolated Wallet Signer origin (`apps/wallet-signer/`).
- **Scale:**
  - Body: `16px / 1.55`
  - `h1`: `clamp(34px, 3.55vw, 49px)`, `letter-spacing: -0.05em` (`32px` at `<=762px`, `29px` at `<=374px`)
  - `h2`: `21px`
  - `h3`: `17px`
  - `.eyebrow`: `12px`, uppercase, `letter-spacing: 1.5px`, `--mint`
  - `.big`: `30px`, `--mint`
- **Touch targets:** Minimum `44×44px` for every interactive control. Primary/secondary action buttons: `52px` min-height on desktop, `48px` on mobile.

## 3. Layout, Navigation & Breakpoints

- **Grid:** Max width `1160px`, 2-column layout `minmax(0, 1fr) 318px`, gap `54px`.
- **Breakpoints:**
  - `<= 930px`: Context sidebar narrows to `266px`, gap `24px`.
  - `<= 762px`: Single-column stack; shared nav drops to row (`order: 5`, `height: 49px`); task tiles switch to 2-column compact icon+text grid; `h1` shrinks to `32px`.
  - `<= 374px`: Compact padding (`13px`), `h1` shrinks to `29px`.
- **Shared Top Navigation (all 4 web surfaces):** `Launch | Marketplace | Services | Wallet` + persistent `Browse only` pill (`$0` automatic spend default).
- **Context Sidebar (`Your agent`):** Shows owner connection status, web wallet status (locked/unlocked/count), automatic spend (`$0 · Off`), and active order quick-link when an order is pending/recoverable.
- **Core Interaction Principles:**
  - One clear primary action per step.
  - Plain-English copy first; protocol, cryptographic, QR, and developer details live inside `<details><summary>` progressive disclosure blocks.
  - Non-destructive defaults: cancel, back, or failed unlock never clears drafts, replaces wallets, or submits payments.

## 4. Experience Lab Screen-to-Sprint Mapping

| Surface | Prototype Screen States | Production Target | Sprint |
|---|---|---|---|
| **Wallet Entry** | `newWallet`, `wallet` | `wallet.agent-os-protocol.com/` | `38.0.1` |
| **Passphrase & Backup** | `firstPayer`, `firstCheck`, `newVault`, `unlock`, `wrong`, `restore`, `file`, `checkfile`, `same`, `backup` | `apps/wallet-signer/public/` | `38.0.2` |
| **Multi-Wallet & Pair** | `pair`, `local`, `paired` | `apps/wallet-signer/public/` | `38.0.3` |
| **Launch** | `connect`, `handoff`, `launch`, `ready` | `apps/website/launch/` | `38.0.4` |
| **Marketplace & Creator** | `market`, `specialists`, `task`, `packs`, `create`, `publish`, `test`, `published` | `apps/website/marketplace/` | `38.0.5` |
| **Services & Checkout** | `services`, `preview`, `review` | `apps/website/services/` | `38.0.6` |
| **Shared Orders & Recovery** | `waiting`, `recover`, `hold`, `done` | All 4 surfaces via `orders-client.js` | `38.0.7` |
| **Desktop Tray Wallet** | `desktop`, `paused`, `quit` | `apps/desktop/` (`--wallet-only`) | `38.0.8` |
| **Desktop Approval** | `deskReview` | `apps/desktop/` private approval window | `38.0.9` |
| **Fizzl Pay Pilot** | Forge via Fizzl Pay card inside `services` | `services` + `pay-cli.ts` + external adapter | `38.0.10` |

## 5. Accessibility Requirements (WCAG 2.1 AA)

- **Color contrast:** Minimum `4.5:1` for body/labels and `3:1` for large text/UI boundaries across dark surfaces and amber hold banners.
- **Keyboard navigation:** Logical tab order, no keyboard traps, `Escape` closes modals/drawers, arrow/enter activation on custom tiles/tabs, skip-to-main link on all pages.
- **Visible focus:** `3px solid #83d4ff` with `4px` offset across every focusable control.
- **Inline errors & announcements:** Field errors attach via `aria-describedby` and `role="alert"`; asynchronous wallet, payment, and recovery updates announce via `aria-live="polite"`.
- **Accessible authentication:** Unlock and restore forms use `autocomplete="current-password"`, allow paste, include a show/hide passphrase toggle, work with password managers, and never include a redundant confirmation field.
