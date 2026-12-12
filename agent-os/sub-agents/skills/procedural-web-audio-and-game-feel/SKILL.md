Title: Procedural Web Audio, Ergonomic Controls & Live Playtest QA
Keywords: procedural-web-audio, sfx-synthesizer, hotkey-focus-guard, radial-touch-wheel, okabe-ito, dark-hud, browser-playtest-qa
Agents: game-audio-ux-and-accessibility-engineer, accessibility, ux, product-qa
When to use: Implement zero-asset procedural Web Audio soundscapes/SFX, keyboard focus guards, mobile radial touch wheels, colorblind accessibility, and live-browser QA sign-off for web/desktop games.
Version: 1.1.0
Last updated: 2026-12-12

Deliver tactile audio feedback, frustration-free desktop/touch controls, WCAG-compliant dark-mode HUDs, and verified zero-error live browser playtests.

---

## Workflow

1. **Synthesize Zero-Asset Web Audio:** Build Web Audio API oscillators, filtered noise, and harmonic envelopes for ambient soundscapes and tactical SFX (construction, horns, clashes, dungeon cues) with safe guards when `AudioContext` is suspended or unavailable in CI/headless browsers.
2. **Harden Global Keyboard Controls:** Ignore shortcuts when focus sits inside `<input>`, `<textarea>`, or `<select>`; blur any focused `<button>` before `Space` toggles game pause so pressing `Space` never accidentally re-clicks a UI button; bind `aria-pressed` states on Pause and Speed buttons.
3. **Clamp Mobile & Tablet Touch Controls:** Compute radial action wheel sector geometry clamped strictly within `(viewportWidth, viewportHeight)` margins so edge taps never clip controls off-screen.
4. **Enforce Accessibility & Visual Hygiene:** Provide Okabe-Ito colorblind-safe overlays, focus-trapped modals (`Escape` close), and dark-palette consistency checks preventing unstyled light-mode card leaks.
5. **Run Live Browser Playtest QA:** Boot the live build in a real browser, click through Quick Start, pan/zoom the canvas, toggle Pause and Speed controls, open core modals, and verify `0` `console.error` and `0` uncaught `pageerror` events.

## Input Schema

```yaml
type: object
required: [targetUrl, viewportWidths]
properties:
  targetUrl: { type: string, format: uri }
  viewportWidths: { type: array, items: { type: integer } }
```

## Output Schema

```yaml
type: object
required: [audioSafeOffline, hotkeyFocusGuarded, radialWheelClamped, consoleErrors, pageErrors]
properties:
  audioSafeOffline: { type: boolean }
  hotkeyFocusGuarded: { type: boolean }
  radialWheelClamped: { type: boolean }
  consoleErrors: { type: integer, maximum: 0 }
  pageErrors: { type: integer, maximum: 0 }
```

## Quality Gate

- Web Audio module executes cleanly in Vitest/Node with zero unhandled rejections.
- Live browser playtest verifies working Pause/Speed controls, responsive touch clamping, and `0` console/page errors.

## Chain Metadata

```yaml
slug: procedural-web-audio-and-game-feel
stage: S5
suggested_next: [accessibility-audit, production-readiness-scan]
```

## Error Handling

- **Browser Autoplay Policy Blocks Sound:** Lazily instantiate and `.resume()` the `AudioContext` inside the first pointer or keydown gesture.
- **Spacebar Double-Triggers Toolbar Button:** Call `document.activeElement.blur()` inside the global `Space` keydown handler after `e.preventDefault()`.
