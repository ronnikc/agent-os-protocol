# Agent OS Protocol design system

Design for someone about to give an agent a real job. Every screen should answer three questions in order. **What can I do here? What will happen? How do I stay in control?**

## Interaction principles

| Principle | Design rule | Example |
| --- | --- | --- |
| Progressive disclosure | Start with the goal, current state and one primary action. Keep details within reach. | Show the recommended supplier and why it qualifies. Offer the full comparison below. |
| Confidence before commitment | Show who acts, what changes, who can see it, and the maximum cost and duration. Make cancellation easy. | “Share with one teammate” opens a review naming the person, service and expiry. |
| Recovery by design | Say what happened, what was saved and how to continue safely. | “Your draft is saved. Reconnect to continue.” |

A visitor can explore a useful example before connecting an account or wallet. Keep **Browse only · $0** visible wherever spending could become relevant. Label samples at entry and on the result.

## Visual language

Use the approved cyan-to-violet mark with the **Agent OS Protocol** wordmark. Keep its proportions and clear space. Use the mark alone in compact navigation with an accessible product name. Keep partner marks separate from the product identity.

Use a dark navy canvas, solid reading surfaces, one mint primary action and modest depth. Reserve large illustrations for an explanation or a decision. Keep the core message legible without artwork. Use simple line icons with consistent stroke weight. Pair unfamiliar icons with text.

### Color and shape

Use semantic tokens from the [shared stylesheet](https://github.com/ronnikc/agent-os-protocol/blob/main/apps/website/shared/phase38-design-system.css). Match their roles across web and native components. The dark palette below is the reference.

| Role | Token | Value |
| --- | --- | --- |
| Canvas, header, panel | `--base`, `--header-bg`, `--paper` | `#080f1d`, `#0b1525`, `#101e31` |
| Inset, sidebar, divider | `--inside`, `--aside-bg`, `--edge` | `#0a1424`, `#0c1829`, `#263952` |
| Heading, body, supporting text | `--head`, `--ice`, `--grey` | `#f3f7ff`, `#c8d9ed`, `#a4b9d2` |
| Primary fill, text on fill, hover | `--mint`, `--mint-ink`, `--mint-hover` | `#4ce4cd`, `#052026`, `#8cf5e4` |
| Secondary emphasis, caution, danger | `--purple`, `--amber`, `--danger-ink` | `#bcb1ff`, `#ffd18a`, `#ffc4cf` |
| Keyboard focus | `--focus-ring` | 3 px solid `#83d4ff` with 4 px offset |

Use the panel, aside, inset and button radii of 21, 18, 13 and 12 px respectively. Prefer space and dividers to nested cards. Use a stronger outline where a control needs a visible boundary. Use text plus a symbol for every status.

Where theme selection is available, offer System, Light and Dark. Preserve the choice. In light mode use dark text, a pale neutral canvas and distinct white surfaces. Recheck focus, selected, disabled, caution and error states in each theme.

### Type and spacing

- Use Inter with native system fallbacks. Use monospace for code and identifiers. Align prices and measurements with tabular numerals.
- Start body text at 16 px with 1.55 line height. Use 34–49 px for task headings, 21 px for sections and 17 px for card headings. Reserve larger display type for the public headline and presentation.
- Use 12–14 px for short metadata. Keep instructions, costs, warnings and decisions at reading size. Use sentence case and descriptive headings.
- Space related items by 8–12 px, groups by 16–24 px and major sections by 32–48 px. Give a primary desktop panel about 26 px of internal space. Shorten line lengths before reducing type.

## Layout and navigation

| Surface | First useful view | Keep close |
| --- | --- | --- |
| Website | A concrete job, its outcome and a way to see the team | Create, Lobby, downloads, trust and resources |
| Launch | Choose a goal or resume unfinished work | Agent, wallet state, spending limit and active order |
| Marketplace and Services | Discover capabilities or inspect one service | Inputs, deliverable, provider, price and free preview when available |
| Wallet | First visit, unlock or return to the requesting app | Selected account, network, backup state, lock and safe cancellation |
| Public Lobby | Selected room, featured task and latest public result | Team, task history, guest Panel and Present |
| Guest Panel | Overview, Agents, Tasks and Activity | Return to the Lobby and a clear read-only label |
| Member and owner views | Assigned work and decisions awaiting review | Role-appropriate messages, approvals and settings |
| Installed desktop | First task or resume recent work | Agents, teams, learning, services, wallet and approvals |
| Compact desktop wallet | Lock state and pending requests | Pause, lock, open workspace and quit |

Use native links for navigation and buttons for actions. Mark the active destination. Preserve relevant context when opening details or returning from another surface. A direct visit needs its own explanation and next step. Never depend on an invisible launcher window.

On focused web tasks, use a centered 1160 px shell with a flexible work area and 318 px context column. At 930 px narrow the context column and reduce the gap. At 762 px stack the content in task order. At 374 px reduce outer spacing before reducing text. Let public storytelling and desktop workspaces use extra width where it improves readability.

On phones, expose a labeled menu and keep the main action within reach. Respect safe areas and the virtual keyboard. On desktop, keep the command palette and expert tools available. Keep pause and emergency controls reachable in a short window. Explain what continues when a window closes.

## Components and behavior

- **Actions.** Use one prominent action per decision. Name the effect, such as “Review quote”, “Save private draft” or “Pause work”. Keep destructive actions separate. Explain why an unavailable action is disabled.
- **Forms.** Keep labels visible. Explain the expected value and its purpose. Put errors next to the field, announce them and retain valid non-sensitive entries. Distinguish creating a passphrase from entering an existing one.
- **Dialogs.** Give each a title, meaningful initial focus, an obvious close action and a safe cancel path. Contain focus, support Escape and restore focus to the trigger or logical next step.
- **Lists and tables.** Lead with the name, role, current work and status. Show the selected room and time of the last update. Distinguish room totals from global totals. Retain headings, units, filters and actions in compact layouts.
- **Charts.** Label values, units and time periods. Provide the same findings in text. Explain why a recommendation wins. Keep hypothetical comparisons separate from the original evidence.
- **Motion.** Use short transitions of about 120–180 ms for feedback. Respect reduced motion. Never animate invented activity. Let the user pause and resume timed sequences.

## States and recovery

| State | What the person sees | Next action |
| --- | --- | --- |
| Loading | Identify the pending section. Keep usable content visible. Unknown counts stay pending. | Provide help or recovery within 10 seconds of a stall. |
| Confirmed empty | Explain what is empty and whose view is selected. | Switch room, clear filters or create an item when permitted. |
| Offline or stale | Show the last confirmed update and which work can continue. | Reconnect or explicitly open a labeled example. |
| Access needed | Explain who can continue. Guest browsing is a normal state. | Continue as guest, request access or return. |
| Awaiting approval | Identify the actor, action, destination and limits. | Review, decline or cancel. |
| Uncertain outcome | “We’re checking your original order.” Show a safe reference. | Check status before offering another attempt. |
| Failed or cancelled | Explain what changed, what remains intact and whether any cost was incurred or is still unknown. | Resume, correct the input or return safely. |
| Complete | Name the result and the scope of completion. | Open the artifact, receipt or next task. |

Use familiar task labels such as Planned, In progress, Blocked, Complete and Cancelled. Distinguish a connected wallet, an unlocked wallet and an approved payment. Label simulated, test and live environments wherever confusion could cause a real action.

## High-consequence interactions

**Identity and payments.** Separate the owner, dedicated payer, sponsor and buyer in plain language. Show the selected network, recipient, asset, amount, fees and maximum total before approval. Ask again if terms change. Distinguish payment confirmation, delivery and acceptance. Offer recovery of the original result.

**Agents and learning.** Start with a job the person can describe in their own words. Distinguish a local name from a verified identity. Show where work runs and what data leaves the device. Keep memory, model training and activation separate. Show the baseline, candidate, review outcome and rollback action.

**Services.** Make a blank custom job as easy to find as a template. Show inputs, expected output, acceptance rule and audience. A private trial, sharing with someone and public publication are separate decisions. Changed terms require fresh review.

**Presenter Mode.** Use only approved public material. Keep private work, account details, notifications, identifiers and local paths off screen. Distinguish live activity from sample replay. Offer pause, step, full screen and a safe exit before showing the private workspace again.

## Ready for design review

- A first-time visitor can identify the goal, current state and next action without coaching.
- Every action works with a keyboard. Focus is visible and unobscured. Touch targets are at least 44 × 44 px. Main action buttons are at least 52 px high on desktop and 48 px on mobile.
- Meet WCAG AA contrast. Check text, controls, focus and status cues in supported themes. Announce important changes without repeatedly interrupting the user.
- Check narrow phones, tablets, the smallest desktop window, meeting laptops and 200% zoom. Verify readable layouts, long labels, safe areas, dialog scrolling and focus return.
- Walk the same task through success, cancellation, missing permissions, slow loading and recovery. Check what is visible after returning, reopening and sharing a screen.

