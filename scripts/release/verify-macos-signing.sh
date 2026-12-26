#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 R Digital
#
# Phase 47 (E47-07) — Cryptographic macOS Developer ID, Hardened Runtime, Notarization & Stapling Verifier.
#
# Validates the built .app bundle, every embedded Mach-O binary (including agent-os-node sidecar),
# and the final .dmg container, writing a safely JSON-serialized report consumed by publish-manifests.
# Never labels an ad-hoc build as Developer ID signed or notarized.

set -euo pipefail

APP_PATH=""
DMG_PATH=""
ARCH=""
REPORT_PATH="signing-verification-macos.json"
DEVELOPER_ID_EXPECTED="false"
REQUIRE_SIGNING="false"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --app)
      [[ $# -ge 2 ]] || { echo "ERROR: --app requires a value" >&2; exit 2; }
      APP_PATH="$2"; shift 2 ;;
    --dmg)
      [[ $# -ge 2 ]] || { echo "ERROR: --dmg requires a value" >&2; exit 2; }
      DMG_PATH="$2"; shift 2 ;;
    --arch)
      [[ $# -ge 2 ]] || { echo "ERROR: --arch requires a value" >&2; exit 2; }
      ARCH="$2"; shift 2 ;;
    --report)
      [[ $# -ge 2 ]] || { echo "ERROR: --report requires a value" >&2; exit 2; }
      REPORT_PATH="$2"; shift 2 ;;
    --developer-id-expected)
      [[ $# -ge 2 ]] || { echo "ERROR: --developer-id-expected requires a value" >&2; exit 2; }
      DEVELOPER_ID_EXPECTED="$2"; shift 2 ;;
    --require-signing)
      [[ $# -ge 2 ]] || { echo "ERROR: --require-signing requires a value" >&2; exit 2; }
      REQUIRE_SIGNING="$2"; shift 2 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

if [[ "$DEVELOPER_ID_EXPECTED" != "true" && "$DEVELOPER_ID_EXPECTED" != "false" ]]; then
  echo "ERROR: --developer-id-expected must be 'true' or 'false' (got: $DEVELOPER_ID_EXPECTED)" >&2
  exit 2
fi
if [[ "$REQUIRE_SIGNING" != "true" && "$REQUIRE_SIGNING" != "false" ]]; then
  echo "ERROR: --require-signing must be 'true' or 'false' (got: $REQUIRE_SIGNING)" >&2
  exit 2
fi

if [[ -z "$DMG_PATH" || ! -f "$DMG_PATH" ]]; then
  echo "ERROR: --dmg path is required and must exist: $DMG_PATH" >&2
  exit 1
fi

if command -v shasum >/dev/null 2>&1; then
  DMG_SHA256=$(shasum -a 256 "$DMG_PATH" | awk '{print $1}' | sed 's/^\\//')
elif command -v sha256sum >/dev/null 2>&1; then
  DMG_SHA256=$(sha256sum "$DMG_PATH" | awk '{print $1}' | sed 's/^\\//')
else
  DMG_SHA256=$(node -e 'const fs=require("node:fs"),c=require("node:crypto");process.stdout.write(c.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"))' "$DMG_PATH")
fi
DMG_BASENAME=$(basename "$DMG_PATH")
CODESIGN_OK="false"
DMG_CODESIGN_OK="false"
SIDECAR_FOUND="false"
HARDENED_RUNTIME_OK="false"
DEVELOPER_ID_AUTH_OK="false"
EMBEDDED_MACHO_OK="false"
EMBEDDED_MACHO_COUNT="0"
STAPLER_APP_OK="false"
STAPLER_DMG_OK="false"
SPCTL_APP_OK="false"
SPCTL_DMG_OK="false"
MODE="ad-hoc-unsigned-dmg"
VERIFIED="false"

mkdir -p "$(dirname "$REPORT_PATH")"

if [[ "$DEVELOPER_ID_EXPECTED" = "true" ]]; then
  if [[ -n "$APP_PATH" && -d "$APP_PATH" ]]; then
    if codesign --verify --deep --strict --verbose=2 "$APP_PATH"; then
      CODESIGN_OK="true"
    fi
    # Capture output into a variable first to avoid SIGPIPE (141) under set -o pipefail with grep -q
    APP_CS_INFO=$(codesign -dv --verbose=4 "$APP_PATH" 2>&1 || true)
    if grep -Eq 'flags=.*runtime' <<< "$APP_CS_INFO"; then
      HARDENED_RUNTIME_OK="true"
    fi
    if grep -Eq 'Authority=Developer ID Application:' <<< "$APP_CS_INFO"; then
      DEVELOPER_ID_AUTH_OK="true"
    fi
    # Verify every embedded Mach-O binary (main binary, agent-os-node sidecar, dylibs) has Hardened Runtime + Developer ID
    ALL_MACHO_OK="true"
    MACHO_FOUND=0
    if [[ -d "$APP_PATH/Contents" ]]; then
      while IFS= read -r -d '' bin; do
        if file -b "$bin" | grep -q 'Mach-O'; then
          MACHO_FOUND=$((MACHO_FOUND + 1))
          if [[ "$bin" == "$APP_PATH/Contents/MacOS/agent-os-node" ]]; then
            SIDECAR_FOUND="true"
          fi
          BIN_INFO=$(codesign -dv --verbose=4 "$bin" 2>&1 || true)
          if ! grep -Eq 'flags=.*runtime' <<< "$BIN_INFO" || ! grep -Eq 'Authority=Developer ID Application:' <<< "$BIN_INFO"; then
            echo "ERROR: Embedded Mach-O lacks Developer ID or Hardened Runtime: $bin" >&2
            ALL_MACHO_OK="false"
          fi
        fi
      done < <(find "$APP_PATH/Contents" -type f -print0)
    fi
    EMBEDDED_MACHO_COUNT="$MACHO_FOUND"
    if [[ "$SIDECAR_FOUND" = "true" && "$MACHO_FOUND" -ge 2 && "$ALL_MACHO_OK" = "true" ]]; then
      EMBEDDED_MACHO_OK="true"
    fi
    if xcrun stapler validate "$APP_PATH"; then
      STAPLER_APP_OK="true"
    fi
    if spctl --assess --type execute --verbose=4 "$APP_PATH"; then
      SPCTL_APP_OK="true"
    fi
  fi
  if codesign --verify --strict --verbose=2 "$DMG_PATH"; then
    DMG_CODESIGN_OK="true"
  fi
  if xcrun stapler validate "$DMG_PATH"; then
    STAPLER_DMG_OK="true"
  fi
  if spctl --assess --type open --context context:primary-signature --verbose=4 "$DMG_PATH"; then
    SPCTL_DMG_OK="true"
  fi
  if [[ "$DMG_CODESIGN_OK" = "true" && "$CODESIGN_OK" = "true" && "$HARDENED_RUNTIME_OK" = "true" && "$DEVELOPER_ID_AUTH_OK" = "true" && "$EMBEDDED_MACHO_OK" = "true" && "$STAPLER_APP_OK" = "true" && "$SPCTL_APP_OK" = "true" && "$STAPLER_DMG_OK" = "true" && "$SPCTL_DMG_OK" = "true" ]]; then
    VERIFIED="true"
    MODE="developer-id-notarized"
  else
    VERIFIED="false"
    MODE="verification-failed"
  fi
else
  # Ad-hoc mode: verify app codesign integrity if present on macOS, but NEVER claim Developer ID or notarized!
  if [[ -n "$APP_PATH" && -d "$APP_PATH" ]] && command -v codesign >/dev/null 2>&1; then
    if codesign --verify --deep --strict --verbose=2 "$APP_PATH"; then
      CODESIGN_OK="true"
    fi
  fi
  MODE="ad-hoc-unsigned-dmg"
  VERIFIED="false"
fi

REPORT_PATH="$REPORT_PATH" \
ARCH="${ARCH:-unknown}" \
MODE="$MODE" \
DEVELOPER_ID_EXPECTED="$DEVELOPER_ID_EXPECTED" \
VERIFIED="$VERIFIED" \
STAPLER_DMG_OK="$STAPLER_DMG_OK" \
DMG_BASENAME="$DMG_BASENAME" \
DMG_SHA256="$DMG_SHA256" \
CODESIGN_OK="$CODESIGN_OK" \
DMG_CODESIGN_OK="$DMG_CODESIGN_OK" \
SIDECAR_FOUND="$SIDECAR_FOUND" \
HARDENED_RUNTIME_OK="$HARDENED_RUNTIME_OK" \
DEVELOPER_ID_AUTH_OK="$DEVELOPER_ID_AUTH_OK" \
EMBEDDED_MACHO_OK="$EMBEDDED_MACHO_OK" \
EMBEDDED_MACHO_COUNT="$EMBEDDED_MACHO_COUNT" \
STAPLER_APP_OK="$STAPLER_APP_OK" \
SPCTL_APP_OK="$SPCTL_APP_OK" \
SPCTL_DMG_OK="$SPCTL_DMG_OK" \
node -e '
  const fs = require("node:fs");
  const b = (k) => process.env[k] === "true";
  const doc = {
    schemaVersion: "phase47.macos_signing_report.v1",
    platform: "macos-" + (process.env.ARCH || "unknown"),
    mode: process.env.MODE,
    developerIdExpected: b("DEVELOPER_ID_EXPECTED"),
    verified: b("VERIFIED"),
    notarized: b("STAPLER_DMG_OK") && b("STAPLER_APP_OK"),
    dmgFile: process.env.DMG_BASENAME,
    dmgSha256: process.env.DMG_SHA256,
    embeddedMachoCount: Number(process.env.EMBEDDED_MACHO_COUNT || 0),
    checks: {
      codesignDeepStrict: b("CODESIGN_OK"),
      dmgSignature: b("DMG_CODESIGN_OK"),
      nodeSidecar: b("SIDECAR_FOUND"),
      hardenedRuntime: b("HARDENED_RUNTIME_OK"),
      developerIdAuthority: b("DEVELOPER_ID_AUTH_OK"),
      embeddedMachoHardenedRuntime: b("EMBEDDED_MACHO_OK"),
      staplerApp: b("STAPLER_APP_OK"),
      staplerDmg: b("STAPLER_DMG_OK"),
      spctlApp: b("SPCTL_APP_OK"),
      spctlDmg: b("SPCTL_DMG_OK"),
    },
  };
  fs.writeFileSync(process.env.REPORT_PATH, JSON.stringify(doc, null, 2) + "\n", "utf8");
'

echo "Wrote macOS signing verification report to $REPORT_PATH (mode=$MODE, verified=$VERIFIED)"

if [[ "$DEVELOPER_ID_EXPECTED" = "true" && "$VERIFIED" != "true" ]]; then
  echo "::error::macOS Developer ID / notarization / Gatekeeper verification failed for $DMG_BASENAME." >&2
  exit 1
fi
if [[ "$REQUIRE_SIGNING" = "true" && "$VERIFIED" != "true" ]]; then
  echo "::error::AGENT_OS_REQUIRE_RELEASE_SIGNING=true requires verified macOS Developer ID signing and notarization." >&2
  exit 1
fi
