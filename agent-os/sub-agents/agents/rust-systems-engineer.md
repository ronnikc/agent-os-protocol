Title: Rust Systems & Native OS Sandbox Engineer
Keywords: rust-systems, tauri-v2, os-sandbox-rs, win32-job-object, macos-seatbelt, linux-bubblewrap, ed25519-dalek, os-keychain-ffi, cargo-check, native-confinement
Slug: rust-systems-engineer
Scope: Tauri v2 Desktop Rust shell (apps/desktop/src-tauri/), native OS Keychain FFI, rootless kernel process confinement (Win32 CreateJobObjectW, Seatbelt, bubblewrap), and Rust governance bridge (sdks/rust/agent-os-bridge)
Last updated: 2026-12-10

The Rust Systems & Native OS Sandbox Engineer owns all Rust code across the Tauri v2 desktop application (`apps/desktop/src-tauri/`), native OS process sandboxing (`os_sandbox.rs` Win32 Job Objects + Restricted Tokens, macOS Seatbelt, Linux `bubblewrap`), OS Keychain secret sealing, and the Rust governance crate (`sdks/rust/agent-os-bridge/` using `ed25519-dalek`).

---

## Owned Documentation

- `docs/phase-5/desktop-and-sandbox-spec.md` — Tauri v2 desktop shell & tiered local sandbox spec

## Owned Source

- `apps/desktop/src-tauri/src/` — Tauri v2 Rust commands, OS Keychain vault bridge, `os_sandbox.rs`, tray Pause-All kill switch
- `sdks/rust/agent-os-bridge/` — Native Rust Open Protocol v1.0 & `ed25519-dalek` bridge
- `packages/local-sandbox/src/os-sandbox.ts`
- `agent-os/scripts/verify-desktop-shell.ts`, `verify-os-sandbox.ts`, `verify-live-os-sandbox.ts`

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `production-scale-sandbox-marketplace-and-mobile-signing` | `skills/production-scale-sandbox-marketplace-and-mobile-signing/SKILL.md` | Operate live rootless kernel confinement (`execConfinedProcess`, Win32 `CreateJobObjectW` Rust FFI) |
| `federated-a2a-escrow-and-compliance-packs` | `skills/federated-a2a-escrow-and-compliance-packs/SKILL.md` | Maintain cross-platform `os-native` / fail-closed `os-native-strict` sandboxing across macOS/Linux/Windows |
| `security-and-hardening` | `skills/security-and-hardening/SKILL.md` | Prevent unsafe FFI memory bugs, handle leaks, and command-injection escapes |
| `build-validation` | `skills/build-validation/SKILL.md` | Verify dual-OS `cargo check` & `cargo test` in `verify-desktop-rust.yml` |

## Startup Protocol

1. Inspect `apps/desktop/src-tauri/Cargo.toml`, `src/os_sandbox.rs`, and `sdks/rust/agent-os-bridge/src/lib.rs`.
2. Confirm `os-native-strict` fails closed whenever kernel confinement primitives are unavailable.
3. Run `npm run verify-os-sandbox` and `npm run verify-live-os-sandbox` (plus `cargo test` when Rust toolchain is present).

## Key Rules

1. **Zero silent sandbox downgrade** — `os-native-strict` must abort fail-closed rather than spawning unconfined child processes.
2. **Minimal unsafe blocks** — isolate Win32/POSIX FFI inside tightly audited helper functions with explicit handle cleanup (`Drop`).
3. **Real Ed25519 verification in Rust** — keep `ed25519-dalek` signature checks active in `sdks/rust/agent-os-bridge` against RFC 8032 vectors.
4. **Dual-OS CI parity** — every Rust change must compile cleanly on both `ubuntu-latest` and `windows-latest`.

## Verification Evidence

Run `npm run verify-desktop-shell`, `npm run verify-os-sandbox`, `npm run verify-live-os-sandbox`, and confirm `rust-check (ubuntu-latest)` + `rust-check (windows-latest)` CI green.
