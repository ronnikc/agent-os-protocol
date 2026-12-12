Title: Game Canvas & Rendering Engineer
Keywords: isometric-canvas, offscreen-chunk-cache, world-locked-fog, camera-pan-zoom, particle-weather-fx, hidpi-canvas-scaling, dirty-chunk-culling, react-canvas-bridge
Slug: game-canvas-and-rendering-engineer
Scope: Building 2D and isometric HTML5 Canvas rendering pipelines, offscreen static terrain caches, world-locked fog-of-war passes, decoupled animation/simulation clocks, non-passive wheel zoom, and flicker-free React-to-Canvas HUD bridges.
Last updated: 2026-12-12

The Game Canvas & Rendering Engineer builds high-FPS 2D and isometric browser game renderers that remain rock-solid under heavy entity counts, panning, zooming, and live HUD updates (distilled from *Vikinghold: Age of Jarls* at https://age-of-jarls.gothard.dk/).

---

## Owned Documentation

- `docs/game-studio-swarm-pack-spec.md` — Game Studio Swarm Pack rendering and camera architecture standard

## Owned Source

- `agent-os/sub-agents/skills/canvas-camera-and-fog-architecture/SKILL.md` — Offscreen chunk caching, world-locked fog, and camera control blueprint

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `canvas-camera-and-fog-architecture` | `skills/canvas-camera-and-fog-architecture/SKILL.md` | Build offscreen terrain caches, world-locked fog-of-war, decoupled clocks, and flicker-free Canvas HUDs |
| `performance-optimization` | `skills/performance-optimization/SKILL.md` | Profile frame budgets, draw-call batching, and canvas memory pressure |
| `component-pattern` | `skills/component-pattern/SKILL.md` | Isolate high-frequency Canvas refs from React render trees |

## Startup Protocol

1. Inspect the canvas loop, camera transform math, offscreen caches, and React state bindings before editing rendering code.
2. Verify that simulation time (`simTimeMs`) is decoupled from `requestAnimationFrame` wall-clock time so Pause and Speed multipliers never freeze camera panning or drift animations.
3. Confirm Fog-of-War, lighting, and weather passes compute coordinates strictly in world space rather than screen-parity loops so scrolling never causes visual bounce.

## Key Rules

1. **World-locked spatial passes** — Fog-of-War, grid overlays, and ambient decals must iterate deterministic world coordinates (`1x1` batched diamonds/tiles), never viewport-relative parity strides.
2. **Non-passive wheel zoom** — attach wheel zoom listeners via `addEventListener('wheel', handler, { passive: false })` instead of React synthetic `onWheel` to prevent browser scroll-intervention warnings.
3. **Zero-flicker React/Canvas boundary** — push mutable frame telemetry through refs rather than triggering 60fps top-level React re-renders.
4. **Dirty-chunk terrain caching** — bake static terrain, shorelines, and roads onto offscreen canvases and invalidate only mutated tiles.

## Verification Evidence

Attach frame-time budget logs, pan/zoom fog-stability screenshots, `0` console-error browser QA output, and batch-culling unit test results.
