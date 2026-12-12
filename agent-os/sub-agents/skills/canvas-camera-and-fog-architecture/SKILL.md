Title: Canvas Camera, Offscreen Caching & World-Locked Fog Architecture
Keywords: isometric-canvas, offscreen-terrain-cache, world-locked-fog, decoupled-sim-clock, non-passive-wheel, batch-culling, react-canvas-bridge
Agents: game-canvas-and-rendering-engineer, frontend, performance-analyst
When to use: Build or debug 2D/isometric HTML5 Canvas game views with offscreen terrain caching, world-locked Fog-of-War, smooth camera pan/zoom, decoupled Pause/Speed clocks, and flicker-free React HUDs.
Version: 1.1.0
Last updated: 2026-12-12

Build high-FPS 2D/isometric HTML5 Canvas renderers that eliminate Fog-of-War scroll bounce, React HUD flicker, passive wheel warnings, and broken Pause/Speed controls.

---

## Workflow

1. **Decouple Simulation Clock from Animation Clock:** Maintain a mutable `simTimeMsRef` incremented only when `!isPaused` (`dt * speedMultiplier`) for villager commutes, weather drift, and production animations, while `requestAnimationFrame` continues running smoothly for camera pan, hover highlights, and zoom even while paused.
2. **World-Lock Fog-of-War & Terrain Overlays:** Compute Fog-of-War, frontier mist, and shoreline passes strictly in deterministic world-tile coordinates using single-batched `1x1` diamonds/tiles (never screen-parity `+= 2` loops that bounce visually when panning).
3. **Cache Static Terrain Offscreen:** Bake static grass, rivers, cliffs, and roads to an offscreen canvas with dirty-chunk invalidation when buildings, walls, or roads mutate, and apply viewport culling for large entity counts.
4. **Attach Non-Passive Wheel Listeners:** Register canvas zoom via `canvas.addEventListener('wheel', onWheel, { passive: false })` and call `e.preventDefault()` cleanly instead of React synthetic `onWheel`.
5. **Isolate Canvas State from React Re-Renders:** Store camera coordinates, pointer hover, and frame telemetry in refs so high-frequency 60fps updates never trigger full React tree re-renders or HUD flicker.

## Input Schema

```yaml
type: object
required: [mapWidth, mapHeight, tileSize]
properties:
  mapWidth: { type: integer, minimum: 8 }
  mapHeight: { type: integer, minimum: 8 }
  tileSize: { type: integer, minimum: 16 }
  devicePixelRatio: { type: number, minimum: 1 }
```

## Output Schema

```yaml
type: object
required: [worldLockedFog, simClockDecoupled, nonPassiveWheel, consoleErrors]
properties:
  worldLockedFog: { type: boolean }
  simClockDecoupled: { type: boolean }
  nonPassiveWheel: { type: boolean }
  consoleErrors: { type: integer, maximum: 0 }
```

## Quality Gate

- Panning across revealed and unrevealed terrain produces zero Fog-of-War jitter or tile-parity bounce.
- Toggling `Paused`, `1x`, `2x`, and `3x` visibly freezes or accelerates world motion while camera pan/zoom remain responsive.
- Live browser check reports `0` console errors and `0` passive-event-listener interventions.

## Chain Metadata

```yaml
slug: canvas-camera-and-fog-architecture
stage: S4
suggested_next: [procedural-web-audio-and-game-feel, verification-gate]
```

## Error Handling

- **Blurry Canvas on Retina/Hi-DPI Displays:** Multiply backing buffer dimensions by `Math.min(window.devicePixelRatio || 1, 2)` and scale the 2D context transform cleanly on resize.
- **HUD Flickering Over Animated Canvas:** Memoize HUD overlays and move per-frame coordinates out of React `useState` into refs.
