// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

// Require exact coverage of the tagged installer set. A successful sha256sum -c
// checks only the entries it is given, which may repeat or omit an installer.
import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { createReadStream, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DESKTOP_INSTALLERS, parseReleaseTag } from './release-plan.mjs';

const [version, installers, sumsFile, reports] = process.argv.slice(2);
if (!version || !installers || !sumsFile) {
  throw Error('usage: verify-desktop-assets.mjs VERSION INSTALLER_DIR SHA256SUMS.txt [REPORT_DIR]');
}
parseReleaseTag('v' + version);
const expected = DESKTOP_INSTALLERS.map(({ name }) => name(version)).sort();
const actual = readdirSync(installers).filter(name => /\.(?:exe|msi|dmg|appimage|deb)$/i.test(name)).sort();
assert.deepEqual(actual, expected, 'Unexpected or missing installer for this release version');

const sums = new Map();
for (const line of readFileSync(sumsFile, 'utf8').replace(/\r?\n$/, '').split(/\r?\n/)) {
  const entry = /^([a-f0-9]{64})  (.+)$/.exec(line);
  assert(entry && expected.includes(entry[2]), 'Invalid or unexpected SHA256SUMS.txt entry');
  assert(!sums.has(entry[2]), 'Duplicate installer in SHA256SUMS.txt');
  sums.set(entry[2], entry[1]);
}
for (const name of expected) {
  assert(sums.has(name), 'Missing installer in SHA256SUMS.txt: ' + name);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(join(installers, name))) hash.update(chunk);
  assert.equal(hash.digest('hex'), sums.get(name), 'Checksum mismatch for ' + name);
}

// The staged feed must describe the verified bytes. On download require the
// very same feed, without passing signing credentials to verify-publication.
const feed = readFileSync(join(dirname(sumsFile), 'latest.json'));
if (reports) {
  const { ed25519_signature: signature, ...payload } = JSON.parse(feed);
  assert.equal(payload.version, version, 'Updater feed version mismatch');
  const repo = process.env.GITHUB_REPOSITORY || 'ronnikc/agent-os-protocol';
  const platforms = {};
  for (const asset of DESKTOP_INSTALLERS) {
    const key = { msi: 'windows-x86_64', appimage: 'linux-x86_64',
      dmg: asset.target.startsWith('aarch64-') ? 'darwin-aarch64' : 'darwin-x86_64' }[asset.bundle];
    if (!key) continue;
    const name = asset.name(version);
    platforms[key] = { url: 'https://github.com/' + repo + '/releases/download/v' + version + '/' + name, sha256: sums.get(name) };
  }
  assert.deepEqual(payload.platforms, platforms, 'Updater feed does not describe the verified installers');
  const pem = process.env.AGENT_OS_UPDATER_ED25519_PRIVATE_KEY_PEM;
  if (pem) {
    const key = createPublicKey(pem.trim());
    assert.equal(key.asymmetricKeyType, 'ed25519', 'Expected an Ed25519 updater signing key');
    assert(signature && verify(null, Buffer.from(JSON.stringify(payload)), key, Buffer.from(signature, 'base64')),
      'Invalid updater feed signature');
  } else {
    assert.equal(signature, undefined, 'Unexpected updater feed signature without a signing key');
  }
} else {
  assert.equal(createHash('sha256').update(feed).digest('hex'), process.env.STAGED_FEED_SHA,
    'Downloaded updater feed differs from staged latest.json');
}

// Verification happens before artifact collection renames the original files.
// Match the reports to those same bytes, including unsigned and ad-hoc builds.
if (reports) {
  const report = platform => {
    const doc = JSON.parse(readFileSync(join(reports, 'signing-verification-' + platform + '.json'), 'utf8'));
    assert.equal(doc.platform, platform, 'Signing report platform mismatch');
    return doc;
  };
  const normalize = name => name.replaceAll('Agent OS Protocol', 'AgentOS').replaceAll(' ', '-');
  const windows = report('windows-x64');
  for (const installer of DESKTOP_INSTALLERS) {
    const name = installer.name(version);
    if (installer.bundle === 'dmg') {
      const mac = report(installer.target.startsWith('aarch64-') ? 'macos-arm64' : 'macos-x64');
      assert.equal(normalize(mac.dmgFile), name, 'Wrong macOS installer in signing report');
      assert.equal(mac.dmgSha256, sums.get(name), 'DMG changed after verification');
    } else if (installer.bundle === 'msi' || installer.bundle === 'nsis') {
      const entries = windows.files.filter(entry => normalize(entry.file) === name);
      assert.equal(entries.length, 1, 'Expected one Windows verification entry for ' + name);
      assert.equal(entries[0].postSha256, sums.get(name), 'Installer changed after verification');
    }
  }
}
console.log('Verified exact SHA-256 coverage of ' + expected.length + ' installers for v' + version);
