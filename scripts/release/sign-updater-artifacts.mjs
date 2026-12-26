// SPDX-License-Identifier: Apache-2.0
// Sign only copies of the six final normalized installers. Never add sidecars
// to the published asset set or sign an updater payload from a build runner.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, createReadStream, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DESKTOP_INSTALLERS, parseReleaseTag } from './release-plan.mjs';

const [version, installers, sumsFile, evidence] = process.argv.slice(2);
parseReleaseTag('v' + version);
const { TAURI_SIGNING_PRIVATE_KEY: key, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: password = '',
  TAURI_UPDATER_PUBLIC_KEY: publicKey, RUNNER_TEMP: temp } = process.env;
assert(key && publicKey && temp, 'Need a Tauri private key and independently pinned public key on the signing runner');
const tools = join(temp, 'desktop-updater-tools');
const scratch = mkdtempSync(join(temp, 'updater-signatures-'));
const publicFile = join(scratch, 'updater.pub');
const sums = readFileSync(sumsFile, 'utf8');
const signatures = new Map();
const digest = async path => {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
};
try {
  writeFileSync(publicFile, Buffer.from(publicKey.trim(), 'base64'));
  for (const installer of DESKTOP_INSTALLERS) {
    const name = installer.name(version);
    const file = join(installers, name);
    const copy = join(scratch, name);
    copyFileSync(file, copy);
    const expected = await digest(copy);
    assert(sums.trimEnd().split(/\r?\n/).includes(expected + '  ' + name), 'Signing checksum mismatch for ' + name);
    const signed = spawnSync(join(tools, 'node_modules/.bin/tauri'), ['signer', 'sign', '--app-version', version, copy], {
      stdio: 'ignore', cwd: scratch, timeout: 120000,
      env: { PATH: process.env.PATH, HOME: scratch, TAURI_SIGNING_PRIVATE_KEY: key, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: password },
    });
    assert.equal(signed.status, 0, 'Tauri signing failed for ' + name);
    // Tauri wraps both its public key and its minisign detached signature in base64.
    const signature = readFileSync(copy + '.sig', 'utf8');
    const detached = copy + '.minisig';
    writeFileSync(detached, Buffer.from(signature, 'base64'));
    const verified = spawnSync(join(tools, 'minisign'), ['-V', '-p', publicFile, '-m', file, '-x', detached], {
      stdio: 'ignore', timeout: 120000, env: { PATH: process.env.PATH },
    });
    assert.equal(verified.status, 0, 'Tauri signature does not verify against pinned key and final installer ' + name);
    assert.equal(await digest(file), expected, 'Installer changed during signing for ' + name);
    signatures.set(name + '.sig', signature);
    rmSync(copy);
  }
  mkdirSync(evidence);
  for (const [name, signature] of signatures) writeFileSync(join(evidence, name), signature);
  writeFileSync(join(evidence, 'SHA256SUMS.txt'), sums);
  console.log('Verified Tauri detached signatures for ' + signatures.size + ' final installers.');
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
