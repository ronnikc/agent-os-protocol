#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Disposable keys and tiny synthetic installers only, even on protected refs.
set -euo pipefail
umask 077
tools="${RUNNER_TEMP:?}/desktop-updater-tools"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
unset TAURI_SIGNING_PRIVATE_KEY TAURI_SIGNING_PRIVATE_KEY_PASSWORD TAURI_UPDATER_PUBLIC_KEY
for name in fixture unrelated; do
  "$tools/node_modules/.bin/tauri" signer generate --ci --write-keys "$tmp/$name" >/dev/null
done
mkdir "$tmp/installers"
node --input-type=module - "$tmp/installers" <<'NODE'
import { DESKTOP_INSTALLERS } from './scripts/release/release-plan.mjs';
import { writeFileSync } from 'node:fs';
for (const { name } of DESKTOP_INSTALLERS) writeFileSync(process.argv[2] + '/' + name('1.2.3'), name('1.2.3'));
NODE
(cd "$tmp/installers"; sha256sum *) > "$tmp/sums"
sign() {
  TAURI_SIGNING_PRIVATE_KEY="$(cat "$tmp/fixture")" TAURI_UPDATER_PUBLIC_KEY="$(cat "$tmp/$1.pub")" \
    node scripts/release/sign-updater-artifacts.mjs 1.2.3 "$tmp/installers" "$tmp/sums" "$tmp/$2"
}
sign fixture verified
cmp "$tmp/sums" "$tmp/verified/SHA256SUMS.txt"
test "$(find "$tmp/verified" -name '*.sig' | wc -l)" -eq 6
while read -r hash name; do
  test -s "$tmp/verified/$name.sig"
  test ! -e "$tmp/installers/$name.sig"
done < "$tmp/sums"
if sign unrelated rejected 2>"$tmp/error"; then exit 1; fi
grep -q 'does not verify against pinned key' "$tmp/error"
test ! -e "$tmp/rejected"
first=$(head -1 "$tmp/sums" | cut -d' ' -f3)
echo changed >> "$tmp/installers/$first"
if sign fixture stale 2>"$tmp/error"; then exit 1; fi
grep -q 'Signing checksum mismatch' "$tmp/error"
test ! -e "$tmp/stale"
