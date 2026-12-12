Title: Game Launch, Steam Rule 13 Separation & Static SEF OG Chronicles
Keywords: steam-rule13, vite-steam-edition, sef-news-og, sitemap-generation, showcase-trailer, zero-cdn-csp, tauri-desktop-release
Agents: game-launch-and-storefront-compliance-specialist, desktop-packaging-engineer, seo, release
When to use: Prepare an indie web/desktop game for public launch and Steam review with compile-time Steam Rule 13 web3 isolation, build-time static SEF news/OG pages, trailer showcase funnels, strict CSP, and Tauri v2 desktop installers.
Version: 1.1.0
Last updated: 2026-12-12

Ship multi-platform indie game releases that pass Steam Rule 13 storefront compliance cleanly while maximizing organic web discoverability with pre-rendered SEF chronicles, unique Open Graph cards, and automated desktop installers.

---

## Workflow

1. **Enforce Steam Rule 13 Compile-Time Separation:** Centralize optional Web3/CCD/x401/x402 UI behind a single feature-flag module (`VITE_STEAM_EDITION=true` forces `ccdLeaguesEnabled: false` and `x402TournamentsEnabled: false`) while guaranteeing core gameplay remains 100% free, playable offline, and zero-wallet.
2. **Pre-Render Static SEF News Chronicles & Unique OG Cards:** Generate static `/news/<slug>/index.html`, `/showcase/index.html`, and `sitemap.xml` during the Vite build so every devlog/phase article serves unique `<meta property="og:*">`, Twitter Card tags, and article-specific artwork directly to social crawlers without JS execution.
3. **Verify Strict Zero-CDN CSP & Private Repo Hygiene:** Enforce `script-src 'self'` in `.htaccess` / reverse-proxy headers, forbid external script CDNs (`esm.sh`, `cdn.jsdelivr.net`), and scan player-facing pages/docs to ensure zero private repository URLs leak publicly.
4. **Align Cross-Platform Version Manifests & Desktop Installers:** Synchronize version strings across `package.json`, `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json`, MCP server metadata, diagnostics, UI banners, and release tags (`vX.Y.Z`) with automated Tauri v2 Windows/macOS/Linux builds and SHA-256 checksums.

## Input Schema

```yaml
type: object
required: [releaseVersion, siteBaseUrl, steamEdition]
properties:
  releaseVersion: { type: string, pattern: "^\\d+\\.\\d+\\.\\d+$" }
  siteBaseUrl: { type: string, format: uri }
  steamEdition: { type: boolean }
```

## Output Schema

```yaml
type: object
required: [steamRule13Compliant, staticSefPagesCount, strictSelfCsp, manifestParityOk]
properties:
  steamRule13Compliant: { type: boolean }
  staticSefPagesCount: { type: integer }
  strictSelfCsp: { type: boolean }
  manifestParityOk: { type: boolean }
```

## Quality Gate

- Unit tests prove `VITE_STEAM_EDITION=true` disables all CCD/x401/x402 league surfaces cleanly.
- Production build emits all static SEF `/news/<slug>/index.html` pages + `sitemap.xml` and passes strict `script-src 'self'` CSP assertions.
- Cross-manifest version parity tests and `npm audit` (`0` vulnerabilities) pass before tagging.

## Chain Metadata

```yaml
slug: game-launch-steam-rule13-and-sef-chronicles
stage: S5
suggested_next: [release-checklist, deployment-verification]
```

## Error Handling

- **Social Crawler Shows Generic Home OG Image on Deep Links:** Verify Apache/Nginx rewrite rules serve pre-rendered `dist/news/<slug>/index.html` before falling back to SPA `index.html`.
- **Desktop Download Link Points to Previous Version:** Confirm frontpage installer resolver reads the latest published GitHub Release once the Tauri tag workflow completes.
