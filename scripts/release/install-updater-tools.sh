#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Install away from the checkout, before the job receives any signing keys.
set -euo pipefail
tools="${RUNNER_TEMP:?}/desktop-updater-tools"
mkdir "$tools"
cd "$tools"
npm install --no-save --package-lock=false --ignore-scripts --no-audit --no-fund @tauri-apps/cli@2.13.1
curl --fail --silent --show-error --location --retry 3 --proto '=https' \
  https://github.com/jedisct1/minisign/releases/download/2.0.1/minisign-2.0.1-linux.tar.gz \
  -o minisign.tar.gz
echo "a6e6f0eb5affcd13b730fcd04acc0537c9260ef03eee0b510af2c35255c4273d  minisign.tar.gz" | sha256sum --check --status
mkdir binaries
tar -xzf minisign.tar.gz -C binaries
while IFS= read -r -d '' candidate; do
  if file -b "$candidate" | grep -q 'ELF .*x86-64'; then
    install -m 755 "$candidate" minisign
    break
  fi
done < <(find binaries -type f -name minisign -print0)
./node_modules/.bin/tauri --version
./minisign -v
