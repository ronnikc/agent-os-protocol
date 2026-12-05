<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 5.5.0 — Clean-Machine Verification, Sandbox Red-Team & Website Download Hub (`AO-5F`)

**Goal:** Prove that a non-developer on a clean Windows, macOS, or Linux machine can install and run Agent OS safely from scratch, verify sandbox isolation against red-team test vectors, and ship an OS-aware Download Hub on `apps/website/`.

**Depends on:** Sprint `5.4.0`

---

## Scope

1. **Clean-Machine Installation Rehearsal (`docs/phase-5/release-evidence.md`):**
   - Test packaged installers on clean Windows 11, macOS (Apple Silicon), and Ubuntu VMs with **zero Node.js, npm, or Git installed**.
   - Record exact install time, OS gatekeeper prompt behavior (exact screenshots/steps), onboarding wizard completion, first Starter Team task in a non-Git folder, snapshot diff review + apply + undo, and clean uninstall.
2. **Automated Sandbox Red-Team Verification Suite (`agent-os/scripts/verify-local-sandbox-security.ts`):**
   - Negative vectors exercising:
     - Path traversal (`../../.ssh/id_rsa`, symlink escape outside `<sandboxDir>`)
     - Host secret env probing (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` must be absent in child env)
     - Cross-origin localhost CSRF (`Origin: https://attacker.example` rejected `403`)
     - Unauthenticated loopback access (rejected `401`)
     - Runaway child process tree / fork timeout (zero survivor processes after kill)
3. **Website Download Hub (`apps/website/index.html`, `app.js`, `styles.css`):**
   - Add an OS-auto-detecting **Download Desktop App** section highlighting Windows (`.msi`/`.exe` + `winget`), macOS (`arm64`/`x64` `.dmg` + `brew` tap), and Linux (`.AppImage`/`.deb`), alongside **"Launch instantly in browser (Swarm Lobby)"**.
   - Include clear, concise 2-step first-launch notes for unsigned macOS/Windows builds so non-developers are never caught off guard.
   - Add checksum verification snippet and link to `docs/phase-5/distribution-and-signing.md`.
4. **Update Platform Docs & Verification Gates:**
   - Update `README.md`, `docs/getting-started.md`, `docs/README.md`, and `agent-os/scripts/verify-launch.ts` to cover desktop installation and `npm run verify-local-sandbox`.

## Verification Gate

- Clean-machine evidence logged for Windows, macOS, and Linux in `docs/phase-5/release-evidence.md`.
- `npm run verify-local-sandbox` and `npm run verify-all` 100% green on dual-OS CI.
- `apps/website/` passes `verify-ui` and `verify-launch` with OS download links matching the GitHub Release asset naming convention.
