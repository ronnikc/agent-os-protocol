// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 38 Sprint 38.0.3 Verification Suite (Real `apps/wallet-signer/public/app.js` UI):
 *  1. Real UI controls for Add/Import Separate Wallet, Rename, Per-Wallet Backup, Per-Wallet Verify,
 *     and Confirmed Removal (with Cancel keeping existing wallet untouched and last-wallet checkbox guard).
 *  2. One authoritative active-wallet record (`meta.activeWalletId` -> `wallets[activeWalletId]`)
 *     across startup, unlock, save, restore, switch, and reload, preserving legacy `vault.primary_v1`.
 *  3. True single-transaction multi-store IndexedDB saves with revision check, full atomic rollback
 *     on mid-transaction failure, and UI / BroadcastChannel updates ONLY after `tx.oncomplete`.
 *  4. Backup verification bound strictly to exact file SHA-256 + selected wallet + current network &
 *     account authority (full vs pending when unavailable vs fail-closed on mismatch/404/threshold),
 *     rehydrated accurately across reload (including legacy `backupVerified: false` backups).
 *  5. Two-tab BroadcastChannel synchronization & grant revocation after committed switch.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as ccdSdk from '@concordium/web-sdk';

const ROOT = process.cwd();

class FakeElement {
  id: string;
  tagName: string;
  type = '';
  value = '';
  checked = false;
  disabled = false;
  hidden = false;
  private _textContent = '';
  get textContent(): string {
    return this._textContent;
  }
  set textContent(v: string) {
    this._textContent = String(v ?? '');
    if (this._textContent === '') this.children = [];
  }
  className = '';
  tabIndex = 0;
  files: Array<{ name: string; text: () => Promise<string> }> = [];
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  attrs: Record<string, string> = {};
  children: FakeElement[] = [];
  parentNode: FakeElement | null = null;
  focused = false;
  listeners: Record<string, Array<(e: any) => any>> = {};

  constructor(tagName = 'div', id = '') {
    this.tagName = tagName.toUpperCase();
    this.id = id;
  }

  addEventListener(type: string, fn: (e: any) => any): void {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type].push(fn);
  }

  async dispatch(type: string, extra: Record<string, any> = {}): Promise<void> {
    const fns = this.listeners[type] || [];
    const ev = { target: this, preventDefault: () => {}, ...extra };
    for (const fn of fns) {
      await fn(ev);
    }
  }

  async click(): Promise<void> {
    if (this.disabled) return;
    await this.dispatch('click');
  }

  focus(): void {
    this.focused = true;
  }

  scrollIntoView(): void {}

  setAttribute(k: string, v: string): void {
    this.attrs[k] = String(v);
  }

  removeAttribute(k: string): void {
    delete this.attrs[k];
  }

  getAttribute(k: string): string | null {
    return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
  }

  appendChild(child: FakeElement): FakeElement {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  insertBefore(newNode: FakeElement, refNode: FakeElement | null): FakeElement {
    newNode.parentNode = this;
    const idx = refNode ? this.children.indexOf(refNode) : -1;
    if (idx >= 0) this.children.splice(idx, 0, newNode);
    else this.children.push(newNode);
    return newNode;
  }

  closest(_sel: string): FakeElement | null {
    return null;
  }

  findAll(pred: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (n: FakeElement) => {
      for (const ch of n.children) {
        if (pred(ch)) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }
}

class AtomicMultiStoreFakeIndexedDB {
  stores = new Map<string, Map<string, any>>();
  readwriteTxCount = 0;
  failOnWriteNumberInNextTx = 0; // 1-based write index inside next readwrite tx to fail & abort!

  constructor(initial: Record<string, Record<string, any>> = {}) {
    for (const s of ['vault', 'wallets', 'backup_verifications', 'meta']) {
      this.stores.set(s, new Map(Object.entries(initial[s] || {}).map(([k, v]) => [k, structuredClone(v)])));
    }
  }

  open(_name: string, _ver?: number): any {
    const req: any = {};
    const self = this;
    queueMicrotask(() => {
      const db = {
        objectStoreNames: { contains: (s: string) => self.stores.has(s) },
        createObjectStore: (s: string) => {
          if (!self.stores.has(s)) self.stores.set(s, new Map());
        },
        transaction: (storeNames: string | string[], mode: string) => {
          const names = Array.isArray(storeNames) ? storeNames : [storeNames];
          if (mode === 'readwrite') self.readwriteTxCount += 1;
          for (const s of names) {
            if (!self.stores.has(s)) self.stores.set(s, new Map());
          }
          const snapshot = new Map<string, Map<string, any>>();
          if (mode === 'readwrite') {
            for (const s of names) {
              snapshot.set(
                s,
                new Map(Array.from(self.stores.get(s)!.entries()).map(([k, v]) => [k, structuredClone(v)])),
              );
            }
          }
          const failAt = mode === 'readwrite' ? self.failOnWriteNumberInNextTx : 0;
          if (mode === 'readwrite' && self.failOnWriteNumberInNextTx > 0) {
            self.failOnWriteNumberInNextTx = 0;
          }
          let writeNum = 0;
          let aborted = false;
          let completed = false;
          let pending = 0;
          let completionScheduled = false;

          const rollback = () => {
            if (mode !== 'readwrite') return;
            for (const [s, saved] of snapshot.entries()) {
              self.stores.set(s, saved);
            }
          };

          const maybeComplete = () => {
            if (aborted || completed || completionScheduled || pending > 0) return;
            completionScheduled = true;
            queueMicrotask(() => {
              completionScheduled = false;
              if (aborted || completed || pending > 0) return;
              completed = true;
              tx.oncomplete?.();
            });
          };

          const tx: any = {
            oncomplete: null,
            onabort: null,
            onerror: null,
            error: null,
            abort: () => {
              if (aborted || completed) return;
              aborted = true;
              rollback();
              queueMicrotask(() => tx.onabort?.());
            },
            objectStore: (name: string) => {
              const target = name || names[0];
              if (!names.includes(target)) {
                throw new Error(`NotFoundError: Store ${target} is not part of this transaction (${names.join(',')})`);
              }
              const getMap = () => self.stores.get(target)!;
              return {
                get: (key: string) => {
                  const r: any = {};
                  pending += 1;
                  queueMicrotask(() => {
                    pending -= 1;
                    if (aborted) return;
                    const map = getMap();
                    r.result = map.has(key) ? structuredClone(map.get(key)) : undefined;
                    r.onsuccess?.();
                    maybeComplete();
                  });
                  return r;
                },
                getAll: () => {
                  const r: any = {};
                  pending += 1;
                  queueMicrotask(() => {
                    pending -= 1;
                    if (aborted) return;
                    r.result = Array.from(getMap().values()).map((v) => structuredClone(v));
                    r.onsuccess?.();
                    maybeComplete();
                  });
                  return r;
                },
                put: (val: any, key: string) => {
                  const r: any = {};
                  pending += 1;
                  queueMicrotask(() => {
                    pending -= 1;
                    if (aborted) return;
                    writeNum += 1;
                    if (failAt > 0 && writeNum === failAt) {
                      aborted = true;
                      rollback();
                      tx.error = new Error(`SIMULATED_MID_TX_WRITE_FAILURE_AT_OP_${writeNum}`);
                      r.error = tx.error;
                      r.onerror?.();
                      tx.onerror?.();
                      return;
                    }
                    getMap().set(key, structuredClone(val));
                    r.onsuccess?.();
                    maybeComplete();
                  });
                  return r;
                },
                delete: (key: string) => {
                  const r: any = {};
                  pending += 1;
                  queueMicrotask(() => {
                    pending -= 1;
                    if (aborted) return;
                    writeNum += 1;
                    if (failAt > 0 && writeNum === failAt) {
                      aborted = true;
                      rollback();
                      tx.error = new Error(`SIMULATED_MID_TX_DELETE_FAILURE_AT_OP_${writeNum}`);
                      r.error = tx.error;
                      r.onerror?.();
                      tx.onerror?.();
                      return;
                    }
                    getMap().delete(key);
                    r.onsuccess?.();
                    maybeComplete();
                  });
                  return r;
                },
              };
            },
          };
          return tx;
        },
      };
      req.result = db;
      req.onupgradeneeded?.();
      req.onsuccess?.();
    });
    return req;
  }
}

function flush(ticks = 14): Promise<void> {
  return new Promise((done) => {
    let n = 0;
    const step = () => {
      n += 1;
      if (n >= ticks) done();
      else setTimeout(step, 5);
    };
    step();
  });
}

async function main(): Promise<void> {
  console.log('\n=== Phase 38 Sprint 38.0.3: Real Wallet UI Multi-Wallet, Single-Tx IDB & Authority Verification ===');

  const tempDir = mkdtempSync(join(tmpdir(), 'aos-p38-multiwallet-'));
  const coreUrl = pathToFileURL(join(ROOT, 'apps/wallet-signer/public/wallet-core.js')).href;
  const sdkUrl = pathToFileURL(join(ROOT, 'apps/wallet-signer/public/vendor/concordium-wallet-sdk.mjs')).href;
  const core = await import(coreUrl);
  const vendorSdk = await import(sdkUrl);
  const walletAppSrc = readFileSync(join(ROOT, 'apps/wallet-signer/public/app.js'), 'utf8')
    .replace("'/vendor/concordium-wallet-sdk.mjs'", JSON.stringify(sdkUrl))
    .replace("'/wallet-core.js'", JSON.stringify(coreUrl));

  const ownerAddr = ccdSdk.AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, (_, i) => (i + 7) & 0xff).buffer).address;
  const acct1 = ccdSdk.AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, (_, i) => (i + 31) & 0xff).buffer).address;
  const acct2 = ccdSdk.AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, (_, i) => (i + 61) & 0xff).buffer).address;
  const acct3 = ccdSdk.AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, (_, i) => (i + 91) & 0xff).buffer).address;
  const key1 = '11'.repeat(32);
  const key2 = '22'.repeat(32);
  const key3 = '33'.repeat(32);
  const pub1 = core.bytesToHex(await vendorSdk.getEd25519PublicKeyAsync(core.hexToBytes(key1)));
  const pub2 = core.bytesToHex(await vendorSdk.getEd25519PublicKeyAsync(core.hexToBytes(key2)));
  const pub3 = core.bytesToHex(await vendorSdk.getEd25519PublicKeyAsync(core.hexToBytes(key3)));
  const pass1 = 'LegacyWallet-Passphrase!2026';
  const pass2 = 'SecondWallet-Passphrase!2026';
  const pass3 = 'ThirdWallet-Passphrase!2026';

  // Legacy v6.0.0 wallet with backupVerified: false stored under vault.primary_v1
  const legacyEnv1 = await core.sealIsolatedVaultEnvelope({
    plaintextPayload: { signingKeyHex: key1, mnemonic: '', importedRawKey: true },
    passphrase: pass1,
    iterations: 5_000,
    publicMetadata: {
      network: 'ccd:testnet',
      backupVerified: false,
      ownerAccountAddress: ownerAddr,
      dedicatedAccountAddress: acct1,
      dedicatedPublicKeyHex: pub1,
      accountStatus: 'confirmed',
      recoveryMode: 'encrypted_backup_only',
    },
  });
  const backupFile1 = JSON.stringify(legacyEnv1);

  // Different re-sealed .aos-vault.json file for the SAME account (acct1/pub1) to prove exact-file SHA-256 binding
  const legacyEnv1Alt = await core.sealIsolatedVaultEnvelope({
    plaintextPayload: { signingKeyHex: key1, mnemonic: '', importedRawKey: true },
    passphrase: pass1,
    iterations: 5_000,
    publicMetadata: {
      network: 'ccd:testnet',
      backupVerified: true,
      ownerAccountAddress: ownerAddr,
      dedicatedAccountAddress: acct1,
      dedicatedPublicKeyHex: pub1,
      accountStatus: 'confirmed',
      recoveryMode: 'encrypted_backup_only',
    },
  });
  const backupFile1Alt = JSON.stringify(legacyEnv1Alt);
  const shaFile1 = await core.computeBackupFileDigestHex(backupFile1);
  const shaFile1Alt = await core.computeBackupFileDigestHex(backupFile1Alt);
  assert.notEqual(shaFile1, shaFile1Alt, 'Different re-sealed files for same account must have distinct SHA-256 digests');

  const env2 = await core.sealIsolatedVaultEnvelope({
    plaintextPayload: { signingKeyHex: key2, mnemonic: '', importedRawKey: true },
    passphrase: pass2,
    iterations: 5_000,
    publicMetadata: {
      network: 'ccd:testnet',
      backupVerified: true,
      ownerAccountAddress: ownerAddr,
      dedicatedAccountAddress: acct2,
      dedicatedPublicKeyHex: pub2,
      accountStatus: 'confirmed',
      recoveryMode: 'encrypted_backup_only',
    },
  });
  const backupFile2 = JSON.stringify(env2);

  const env3 = await core.sealIsolatedVaultEnvelope({
    plaintextPayload: { signingKeyHex: key3, mnemonic: '', importedRawKey: true },
    passphrase: pass3,
    iterations: 5_000,
    publicMetadata: {
      network: 'ccd:mainnet',
      backupVerified: true,
      ownerAccountAddress: ownerAddr,
      dedicatedAccountAddress: acct3,
      dedicatedPublicKeyHex: pub3,
      accountStatus: 'confirmed',
      recoveryMode: 'encrypted_backup_only',
    },
  });
  const backupFile3 = JSON.stringify(env3);

  const sharedIdb = new AtomicMultiStoreFakeIndexedDB({ vault: { primary_v1: legacyEnv1 } });

  // Shared BroadcastChannel bus so two mounted tabs communicate in real time,
  // restoring each peer tab's own window/document before delivering its message!
  const broadcastBus = new Set<{ onmessage: ((ev: any) => void) | null; ownerDoc: any; ownerWin: any }>();
  const broadcastLog: any[] = [];
  class BusBroadcastChannel {
    onmessage: ((ev: any) => void) | null = null;
    ownerDoc: any;
    ownerWin: any;
    constructor(_name: string) {
      this.ownerDoc = (globalThis as any).document;
      this.ownerWin = (globalThis as any).window;
      broadcastBus.add(this);
    }
    postMessage(msg: any) {
      broadcastLog.push(structuredClone(msg));
      for (const peer of broadcastBus) {
        if (peer !== this && typeof peer.onmessage === 'function') {
          setTimeout(() => {
            const prevDoc = (globalThis as any).document;
            const prevWin = (globalThis as any).window;
            (globalThis as any).document = peer.ownerDoc;
            (globalThis as any).window = peer.ownerWin;
            try {
              peer.onmessage?.({ data: structuredClone(msg) });
            } finally {
              // Keep peer's DOM active briefly for its microtask IDB lookup
              setTimeout(() => {
                if ((globalThis as any).document === peer.ownerDoc) {
                  (globalThis as any).document = prevDoc;
                  (globalThis as any).window = prevWin;
                }
              }, 25);
            }
          }, 5);
        }
      }
    }
    close() {
      broadcastBus.delete(this);
    }
  }

  let chainAuthorityMode: 'unavailable' | 'valid' | 'revoked' | 'not_found' = 'unavailable';
  let beforeAuthorityResponse: (() => Promise<void>) | undefined;
  const origBC = (globalThis as any).BroadcastChannel;
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;
  const origSetInterval = globalThis.setInterval;
  const blobRegistry = new Map<string, Blob>();
  let blobIdx = 0;
  let tabSeq = 0;

  async function mountTab() {
    tabSeq += 1;
    const elements = new Map<string, FakeElement>();
    const html = readFileSync(join(ROOT, 'apps/wallet-signer/public/index.html'), 'utf8');
    for (const m of html.matchAll(/<([a-z0-9-]+)[^>]*\sid="([^"]+)"/gi)) {
      const tag = m[1].toLowerCase();
      const id = m[2];
      const el = new FakeElement(tag, id);
      if (/\shidden(?:\s|>|\/)/i.test(m[0])) el.hidden = true;
      elements.set(id, el);
    }
    elements.get('wallet-network')!.value = 'ccd:testnet';

    const downloadedTexts: string[] = [];
    const launcherMessages: any[] = [];
    const winListeners: Record<string, Array<(e: any) => any>> = {};
    const timers: Array<ReturnType<typeof setInterval>> = [];

    const opener = {
      postMessage: (msg: any, _origin: string) => {
        launcherMessages.push(msg);
      },
    };

    const fakeDoc: any = {
      title: 'Wallet',
      head: new FakeElement('head'),
      body: new FakeElement('body'),
      getElementById: (id: string) => elements.get(id) ?? null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: (tag: string) => {
        const el = new FakeElement(tag);
        if (tag.toLowerCase() === 'a') {
          el.click = async () => {
            const blob = blobRegistry.get((el as any).href || '');
            if (blob) downloadedTexts.push(await blob.text());
          };
        }
        return el;
      },
    };

    const fakeWin: any = {
      location: {
        origin: 'https://wallet.agent-os-protocol.com',
        pathname: '/',
        search: `?launcherOrigin=${encodeURIComponent('https://agent-os-protocol.com')}&ownerAddress=${encodeURIComponent(ownerAddr)}&network=ccd%3Atestnet&pairingChallenge=ch_mw_1`,
        hash: '',
      },
      history: { replaceState: () => {} },
      opener,
      confirm: () => true,
      addEventListener: (type: string, fn: (e: any) => any) => {
        if (!winListeners[type]) winListeners[type] = [];
        winListeners[type].push(fn);
      },
      dispatchMessage: async (data: any, origin = 'https://agent-os-protocol.com') => {
        let reply: any = null;
        opener.postMessage = (payload: any) => {
          launcherMessages.push(payload);
          reply = payload;
        };
        for (const fn of winListeners.message || []) {
          await fn({ origin, source: opener, data });
        }
        return reply;
      },
      dispatchKeydown: async (key: string) => {
        for (const fn of winListeners.keydown || []) {
          await fn({ key, preventDefault: () => {} });
        }
      },
    };

    const fakeFetch = async (url: string) => {
      if (url === '/config.json') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            allowedLauncherOrigins: ['https://agent-os-protocol.com'],
            lobbyOrigin: 'https://lobby.agent-os-protocol.com',
          }),
        };
      }
      if (url.includes('/v1/accBalance/')) {
        const beforeReply = beforeAuthorityResponse;
        beforeAuthorityResponse = undefined;
        if (beforeReply) await beforeReply();
        if (chainAuthorityMode === 'unavailable') {
          throw new Error('Network offline');
        }
        if (chainAuthorityMode === 'not_found') {
          return { ok: false, status: 404, json: async () => ({}) };
        }
        const addr = decodeURIComponent(url.split('/v1/accBalance/')[1]);
        const pub = addr === acct1 ? pub1 : addr === acct2 ? pub2 : pub3;
        const verifyKey = chainAuthorityMode === 'revoked' ? 'ff'.repeat(32) : pub;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            finalizedBalance: {
              accountAtDisposal: '10000000',
              accountThreshold: 1,
              accountCredentials: {
                '0': {
                  value: {
                    contents: {
                      credentialPublicKeys: {
                        threshold: 1,
                        keys: { '0': { verifyKey } },
                      },
                    },
                  },
                },
              },
            },
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };

    const tabChannels: Array<{ close: () => void }> = [];
    const origBusAdd = BusBroadcastChannel;
    class TabBroadcastChannel extends origBusAdd {
      constructor(name: string) {
        super(name);
        tabChannels.push(this);
      }
    }
    const activate = () => {
      (globalThis as any).window = fakeWin;
      (globalThis as any).document = fakeDoc;
      (globalThis as any).indexedDB = sharedIdb;
      (globalThis as any).fetch = fakeFetch;
      (globalThis as any).BroadcastChannel = TabBroadcastChannel;
    };
    (URL as any).createObjectURL = (blob: Blob) => {
      const id = `blob:mw-${++blobIdx}`;
      blobRegistry.set(id, blob);
      return id;
    };
    (URL as any).revokeObjectURL = () => {};
    (globalThis as any).setInterval = (fn: any, ms: number) => {
      const h = origSetInterval(fn, ms);
      h.unref?.();
      timers.push(h);
      return h;
    };
    activate();

    const modPath = join(tempDir, `wallet-ui-tab-${tabSeq}.mjs`);
    writeFileSync(modPath, walletAppSrc, 'utf8');
    await import(pathToFileURL(modPath).href);
    await flush(14);

    const rowButtons = (walletId: string, action: string) =>
      elements
        .get('multi-wallet-list')!
        .findAll((el) => el.tagName === 'BUTTON' && el.dataset.walletId === walletId && el.dataset.action === action)[0];

    const listRows = () =>
      elements.get('multi-wallet-list')!.findAll((el) => el.className === 'wallet-list-item');

    return {
      elements,
      downloadedTexts,
      launcherMessages,
      fakeWin,
      rowButtons,
      listRows,
      activate,
      cleanup: () => {
        for (const t of timers) clearInterval(t);
        for (const ch of tabChannels) ch.close();
      },
    };
  }

  try {
    // -------------------------------------------------------------------------
    // 1. Legacy primary_v1 migrates non-destructively on startup, preserving primary_v1
    // -------------------------------------------------------------------------
    const tab1 = await mountTab();
    assert.equal(tab1.elements.get('multi-wallet-total')!.textContent, '1', 'Legacy v1 migrated to 1 named wallet');
    assert.ok(sharedIdb.stores.get('vault')?.get('primary_v1'), 'Legacy vault.primary_v1 preserved untouched');
    assert.equal(
      tab1.elements.get('returning-backup-badge')!.textContent,
      'Backup check needed',
      'Legacy backupVerified:false starts unverified before exact-file check',
    );
    const wallet1Id = sharedIdb.stores.get('meta')!.get('activeWalletId') as string;
    assert.ok(wallet1Id, 'Authoritative meta.activeWalletId populated on startup');

    // Confirm migration is idempotent across repeated boots/reloads (zero duplicate wallets, primary_v1 untouched)
    const tabIdem = await mountTab();
    assert.equal(sharedIdb.stores.get('wallets')!.size, 1, 'Repeated startup migration MUST be idempotent (no duplicate wallet)');
    assert.equal(sharedIdb.stores.get('meta')!.get('activeWalletId'), wallet1Id);
    assert.equal(
      JSON.stringify(sharedIdb.stores.get('vault')!.get('primary_v1')),
      backupFile1,
      'Legacy vault.primary_v1 bytes remain untouched across repeated migrations',
    );
    tabIdem.cleanup();
    tab1.activate();
    console.log('  [PASS] 38.0.3-1: Startup migrated legacy primary_v1 idempotently into authoritative wallets+meta while preserving primary_v1');

    // -------------------------------------------------------------------------
    // 2. Real UI: Add separate wallet via UI + Cancel keeps existing wallet untouched
    // -------------------------------------------------------------------------
    await tab1.elements.get('btn-add-separate-wallet')!.click();
    assert.equal(tab1.elements.get('add-separate-mode-banner')!.hidden, false, 'Add-separate banner visible');
    await tab1.elements.get('btn-cancel-add-separate')!.click();
    assert.equal(tab1.elements.get('add-separate-mode-banner')!.hidden, true);
    assert.equal(sharedIdb.stores.get('wallets')!.size, 1, 'Cancelled add leaves wallet count unchanged');
    assert.equal(sharedIdb.stores.get('meta')!.get('activeWalletId'), wallet1Id, 'Cancelled add keeps active wallet');

    // Now actually add Wallet 2 via UI (`btn-add-separate-wallet` -> restore backup file -> single tx!)
    chainAuthorityMode = 'valid';
    const txBeforeAdd2 = sharedIdb.readwriteTxCount;
    await tab1.elements.get('btn-add-separate-wallet')!.click();
    assert.equal(tab1.elements.get('setup-new-passphrase-row')!.hidden, true, 'Encrypted-file restore hides new-password fields');
    tab1.elements.get('wallet-label-input')!.value = 'QA Buyer';
    tab1.elements.get('restore-backup-file')!.files = [{ name: 'wallet2.aos-vault.json', text: async () => backupFile2 }];
    await tab1.elements.get('restore-backup-file')!.dispatch('change');
    tab1.elements.get('restore-file-passphrase')!.value = pass2;
    await tab1.elements.get('btn-confirm-restore')!.click();
    await flush(16);
    assert.equal(sharedIdb.readwriteTxCount - txBeforeAdd2, 1, 'Adding separate wallet + verification MUST be ONE single IndexedDB tx!');
    assert.equal(tab1.elements.get('multi-wallet-total')!.textContent, '2');
    assert.equal(sharedIdb.stores.get('meta')!.get('activeWalletId'), wallet1Id, 'Active wallet stays Wallet 1 after adding Wallet 2');
    const wallet2Id = Array.from(sharedIdb.stores.get('wallets')!.keys()).find((k) => k !== wallet1Id)!;
    assert.ok(wallet2Id);

    // Also add Wallet 3 via normal restore dialog's `#btn-restore-add-separate` button!
    await tab1.elements.get('tab-restore-file')!.click();
    tab1.elements.get('wallet-label-input')!.value = 'Mainnet Ops';
    tab1.elements.get('restore-backup-file')!.files = [{ name: 'wallet3.aos-vault.json', text: async () => backupFile3 }];
    await tab1.elements.get('restore-backup-file')!.dispatch('change');
    tab1.elements.get('restore-file-passphrase')!.value = pass3;
    await tab1.elements.get('btn-confirm-restore')!.click();
    await flush(14);
    assert.equal(tab1.elements.get('restore-replace-confirm-box')!.hidden, false, 'Restore over existing wallet shows choice box');
    await tab1.elements.get('btn-restore-add-separate')!.click();
    await flush(16);
    assert.equal(tab1.elements.get('multi-wallet-total')!.textContent, '3');
    const wallet3Id = Array.from(sharedIdb.stores.get('wallets')!.keys()).find((k) => k !== wallet1Id && k !== wallet2Id)!;
    assert.ok(wallet3Id);
    console.log('  [PASS] 38.0.3-2: Real UI Add/Import separate wallets + Cancel keeps active wallet untouched (single IDB tx)');

    // -------------------------------------------------------------------------
    // 3. Real UI: Rename wallet + Escape focus recovery + Per-wallet Backup Download
    // -------------------------------------------------------------------------
    const renameTrigger = tab1.rowButtons(wallet2Id, 'rename');
    await renameTrigger.click();
    assert.equal(tab1.elements.get('rename-wallet-dialog')!.hidden, false);
    renameTrigger.focused = false;
    await tab1.fakeWin.dispatchKeydown('Escape');
    assert.equal(tab1.elements.get('rename-wallet-dialog')!.hidden, true, 'Escape must close rename dialog');
    assert.equal(renameTrigger.focused, true, 'Escape must restore focus to triggering Rename button');

    const txBeforeRename = sharedIdb.readwriteTxCount;
    await tab1.rowButtons(wallet2Id, 'rename').click();
    assert.equal(tab1.elements.get('rename-wallet-dialog')!.hidden, false);
    tab1.elements.get('rename-wallet-input')!.value = 'Daily Commerce Payer';
    await tab1.elements.get('btn-confirm-rename-wallet')!.click();
    await flush(14);
    assert.equal(sharedIdb.readwriteTxCount - txBeforeRename, 1, 'Rename MUST be ONE single IndexedDB tx');
    assert.equal(sharedIdb.stores.get('wallets')!.get(wallet2Id).label, 'Daily Commerce Payer');

    // Per-wallet backup download for non-active Wallet 2 without switching active wallet!
    const dlBefore = tab1.downloadedTexts.length;
    await tab1.rowButtons(wallet2Id, 'backup').click();
    await flush(8);
    assert.equal(tab1.downloadedTexts.length, dlBefore + 1);
    assert.equal(JSON.parse(tab1.downloadedTexts[tab1.downloadedTexts.length - 1]).publicMetadata.dedicatedAccountAddress, acct2);
    assert.equal(sharedIdb.stores.get('meta')!.get('activeWalletId'), wallet1Id, 'Per-wallet backup must not switch active wallet');
    console.log('  [PASS] 38.0.3-3: Real UI Rename & Per-Wallet Backup download verified');

    // -------------------------------------------------------------------------
    // 4. Strict Per-Wallet Backup Verification: Pending when offline, Full when chain confirms,
    //    Fail-closed on mismatch/revoked key, and Badge Rehydration across Reload!
    // -------------------------------------------------------------------------
    // 4a. Older backupVerified:false file with offline/unavailable chain -> PENDING (never full!)
    chainAuthorityMode = 'unavailable';
    await tab1.rowButtons(wallet1Id, 'verify').click();
    assert.equal(tab1.elements.get('one-file-verify-panel')!.hidden, false);
    tab1.elements.get('one-file-verify-input')!.files = [{ name: 'legacy1.aos-vault.json', text: async () => backupFile1 }];
    tab1.elements.get('one-file-verify-pass')!.value = pass1;
    await tab1.elements.get('btn-one-file-verify-run')!.click();
    await flush(16);
    assert.match(tab1.elements.get('returning-backup-badge')!.textContent, /pending/i, 'Offline chain authority MUST show pending, not full');

    // Reload Tab -> pending badge MUST rehydrate from verified evidence in backup_verifications!
    const tabReloadPending = await mountTab();
    assert.match(
      tabReloadPending.elements.get('returning-backup-badge')!.textContent,
      /pending/i,
      'Pending verification badge MUST rehydrate after reload',
    );
    tabReloadPending.cleanup();
    tab1.activate();

    // 4b. Revoked on-chain key -> FAIL CLOSED!
    chainAuthorityMode = 'revoked';
    await tab1.rowButtons(wallet1Id, 'verify').click();
    tab1.elements.get('one-file-verify-input')!.files = [{ name: 'legacy1.aos-vault.json', text: async () => backupFile1 }];
    tab1.elements.get('one-file-verify-pass')!.value = pass1;
    await tab1.elements.get('btn-one-file-verify-run')!.click();
    await flush(16);
    assert.match(tab1.elements.get('one-file-verify-status')!.textContent, /KEY_NOT_FOUND_ON_ACCOUNT/, 'Revoked key must fail closed');

    // 4c. Wrong wallet's backup (Wallet 2 file verified against Wallet 1) -> FAIL CLOSED!
    chainAuthorityMode = 'valid';
    await tab1.rowButtons(wallet1Id, 'verify').click();
    tab1.elements.get('one-file-verify-input')!.files = [{ name: 'wallet2.aos-vault.json', text: async () => backupFile2 }];
    tab1.elements.get('one-file-verify-pass')!.value = pass2;
    await tab1.elements.get('btn-one-file-verify-run')!.click();
    await flush(16);
    assert.match(tab1.elements.get('one-file-verify-status')!.textContent, /BACKUP_WALLET_MISMATCH/, 'Cross-wallet backup must be rejected');

    // 4d. Valid exact legacy file + confirmed live 1/1 chain authority -> FULL VERIFIED + rehydrates on reload!
    chainAuthorityMode = 'valid';
    await tab1.rowButtons(wallet1Id, 'verify').click();
    tab1.elements.get('one-file-verify-input')!.files = [{ name: 'legacy1.aos-vault.json', text: async () => backupFile1 }];
    tab1.elements.get('one-file-verify-pass')!.value = pass1;
    await tab1.elements.get('btn-one-file-verify-run')!.click();
    await flush(16);
    assert.equal(tab1.elements.get('returning-backup-badge')!.textContent, 'Verified (exact file + chain authority)');
    assert.ok(
      sharedIdb.stores.get('backup_verifications')!.has(`${wallet1Id}:${shaFile1}`),
      'Exact file SHA-256 verification record stored under wallet1Id:shaFile1',
    );
    assert.equal(
      sharedIdb.stores.get('backup_verifications')!.has(`${wallet1Id}:${shaFile1Alt}`),
      false,
      'Unchecked alternate file for same account must NOT be marked verified yet',
    );
    assert.equal(
      await core.computeBackupFileDigestHex(backupFile1),
      shaFile1,
      'Original downloaded backup file bytes remain strictly unmodified',
    );

    // 4e. Different re-sealed file for the SAME account verifies under its own exact SHA-256 key!
    await tab1.rowButtons(wallet1Id, 'verify').click();
    tab1.elements.get('one-file-verify-input')!.files = [{ name: 'legacy1-alt.aos-vault.json', text: async () => backupFile1Alt }];
    tab1.elements.get('one-file-verify-pass')!.value = pass1;
    await tab1.elements.get('btn-one-file-verify-run')!.click();
    await flush(16);
    assert.ok(
      sharedIdb.stores.get('backup_verifications')!.has(`${wallet1Id}:${shaFile1Alt}`),
      'Alternate re-sealed file for same account stored under distinct wallet1Id:shaFile1Alt key',
    );
    // Re-verifying the original file confirms prior exact-file readback via getBackupVerification!
    await tab1.rowButtons(wallet1Id, 'verify').click();
    tab1.elements.get('one-file-verify-input')!.files = [{ name: 'legacy1.aos-vault.json', text: async () => backupFile1 }];
    tab1.elements.get('one-file-verify-pass')!.value = pass1;
    await tab1.elements.get('btn-one-file-verify-run')!.click();
    await flush(16);
    assert.match(
      tab1.elements.get('one-file-verify-status')!.textContent,
      /previously checked file re-confirmed/i,
      'getBackupVerification readback must detect previously verified exact file',
    );

    const tabReloadFull = await mountTab();
    assert.equal(
      tabReloadFull.elements.get('returning-backup-badge')!.textContent,
      'Verified (exact file + chain authority)',
      'Full verification badge MUST rehydrate after reload for older backupVerified:false file',
    );
    tabReloadFull.cleanup();
    tab1.activate();
    console.log('  [PASS] 38.0.3-4: Exact-file + selected-wallet + chain-authority verification (pending vs full vs revoked vs alt-file) & reload badge rehydration verified');

    // -------------------------------------------------------------------------
    // 5. Mid-Transaction Multi-Store Failure Rolls Back Atomically + Reload BOTH Tabs
    //    AND Stale Selection from Tab 2 Fails Closed with VAULT_CONFLICT!
    // -------------------------------------------------------------------------
    const bcCountBeforeFail = broadcastLog.length;
    const prevActiveBeforeFail = sharedIdb.stores.get('meta')!.get('activeWalletId');
    const prevRegRevBeforeFail = sharedIdb.stores.get('meta')!.get('registryRevision');
    const prevWalletLabels = Array.from(sharedIdb.stores.get('wallets')!.entries()).map(([k, v]) => [k, v.label]);
    const prevVerKeys = Array.from(sharedIdb.stores.get('backup_verifications')!.keys()).sort();
    // Fail on the 2nd write op inside the single multi-store switch tx (1st op writes activeWalletId, 2nd writes registryRevision)
    sharedIdb.failOnWriteNumberInNextTx = 2;
    await tab1.rowButtons(wallet2Id, 'switch').click();
    await tab1.elements.get('btn-confirm-switch-wallet')!.click();
    await flush(16);
    assert.equal(sharedIdb.stores.get('meta')!.get('activeWalletId'), prevActiveBeforeFail, 'Failed multi-store tx MUST roll back activeWalletId!');
    assert.equal(sharedIdb.stores.get('meta')!.get('registryRevision'), prevRegRevBeforeFail, 'Failed multi-store tx MUST roll back registryRevision!');
    assert.equal(broadcastLog.length, bcCountBeforeFail, 'Failed multi-store tx MUST NOT broadcast to sibling tabs!');
    assert.deepEqual(
      Array.from(sharedIdb.stores.get('wallets')!.entries()).map(([k, v]) => [k, v.label]),
      prevWalletLabels,
      'Failed multi-store tx preserves all wallet records identically',
    );
    assert.deepEqual(
      Array.from(sharedIdb.stores.get('backup_verifications')!.keys()).sort(),
      prevVerKeys,
      'Failed multi-store tx preserves all verification records identically',
    );
    // Reload BOTH tabs after mid-transaction abort and compare full restored state
    const tabAbortReloadA = await mountTab();
    const tabAbortReloadB = await mountTab();
    assert.equal(tabAbortReloadA.elements.get('multi-wallet-total')!.textContent, '3');
    assert.equal(tabAbortReloadB.elements.get('multi-wallet-total')!.textContent, '3');
    assert.equal(
      tabAbortReloadA.elements.get('returning-backup-badge')!.textContent,
      'Verified (exact file + chain authority)',
    );
    assert.equal(
      tabAbortReloadB.elements.get('returning-backup-badge')!.textContent,
      'Verified (exact file + chain authority)',
    );

    // Stale switch selection from Tab B: Tab B stages switch at rev N, Tab A commits a rename advancing rev to N+1,
    // then Tab B tries to confirm its stale switch -> MUST abort with VAULT_CONFLICT without applying!
    tabAbortReloadB.activate();
    await tabAbortReloadB.rowButtons(wallet3Id, 'switch').click();
    assert.equal(tabAbortReloadB.elements.get('staged-switch-dialog')!.hidden, false);

    tabAbortReloadA.activate();
    await tabAbortReloadA.rowButtons(wallet3Id, 'rename').click();
    tabAbortReloadA.elements.get('rename-wallet-input')!.value = 'Mainnet Ops v2';
    await tabAbortReloadA.elements.get('btn-confirm-rename-wallet')!.click();
    await flush(14);
    assert.equal(sharedIdb.stores.get('wallets')!.get(wallet3Id).label, 'Mainnet Ops v2');

    tabAbortReloadB.activate();
    const bcBeforeStale = broadcastLog.length;
    await tabAbortReloadB.elements.get('btn-confirm-switch-wallet')!.click();
    await flush(16);
    assert.equal(
      sharedIdb.stores.get('meta')!.get('activeWalletId'),
      prevActiveBeforeFail,
      'Stale switch from Tab 2 MUST NOT overwrite activeWalletId after registry revision changed',
    );
    assert.match(
      tabAbortReloadB.elements.get('multi-wallet-status')!.textContent,
      /VAULT_CONFLICT/i,
      'Stale switch from Tab 2 must report VAULT_CONFLICT',
    );
    assert.equal(broadcastLog.length, bcBeforeStale, 'Rejected stale switch MUST NOT broadcast');
    tabAbortReloadA.cleanup();
    tabAbortReloadB.cleanup();
    tab1.activate();
    console.log('  [PASS] 38.0.3-5: Mid-transaction abort rolled back cleanly across reloaded tabs & stale Tab 2 switch rejected with VAULT_CONFLICT');

    // -------------------------------------------------------------------------
    // 6. Two Tabs + Cancelled Switch + Committed Switch + Reload Authoritative Active Wallet
    // -------------------------------------------------------------------------
    const tab2 = await mountTab();
    // Unlock Wallet 1 in Tab 2 and bind a session grant!
    tab2.elements.get('wallet-passphrase')!.value = pass1;
    await tab2.elements.get('btn-unlock-vault')!.click();
    await flush(16);
    // Wait — legacyEnv1 had backupVerified: false, so bind grant after switching to verified Wallet 2!
    // First test CANCELLED switch in Tab 1 leaves active wallet = Wallet 1!
    tab1.activate();
    const bcBeforeCancel = broadcastLog.length;
    await tab1.rowButtons(wallet2Id, 'switch').click();
    assert.equal(tab1.elements.get('staged-switch-dialog')!.hidden, false);
    await tab1.elements.get('btn-cancel-switch-wallet')!.click();
    await flush(10);
    assert.equal(sharedIdb.stores.get('meta')!.get('activeWalletId'), wallet1Id, 'Cancelled switch keeps Wallet 1 active');
    assert.equal(broadcastLog.length, bcBeforeCancel, 'Cancelled switch broadcasts nothing');

    // Now COMMIT switch to Wallet 2 in Tab 1 (single tx!)
    const txBeforeSwitch = sharedIdb.readwriteTxCount;
    await tab1.rowButtons(wallet2Id, 'switch').click();
    await tab1.elements.get('btn-confirm-switch-wallet')!.click();
    await flush(16);
    assert.equal(sharedIdb.readwriteTxCount - txBeforeSwitch, 1, 'Switch MUST commit in ONE single IndexedDB tx');
    assert.equal(sharedIdb.stores.get('meta')!.get('activeWalletId'), wallet2Id);
    // Legacy primary_v1 MUST still be preserved as Wallet 1 (never overwritten by switch!)
    assert.equal(sharedIdb.stores.get('vault')!.get('primary_v1').publicMetadata.dedicatedAccountAddress, acct1, 'primary_v1 preserved untouched for v1 migration');

    // RELOAD fresh Tab 3: MUST boot into Wallet 2 (NOT original primary_v1 Wallet 1!)
    const tab3 = await mountTab();
    assert.equal(tab3.elements.get('returning-wallet-label')!.textContent, 'Daily Commerce Payer', 'Reload boots into authoritative Wallet 2, not primary_v1');
    assert.ok(tab3.elements.get('returning-wallet-summary')!.textContent.includes(acct2.slice(0, 10)), 'Reload summary shows Wallet 2 address');

    // Unlock Wallet 2 in Tab 3 using single-purpose unlock panel:
    // test wrong passphrase, delayed success (>120ms, proving no 50ms timeout race!), and cancellation!
    const subtle = globalThis.crypto.subtle;
    const origDecryptDesc = Object.getOwnPropertyDescriptor(subtle, 'decrypt');
    const origDecrypt = subtle.decrypt.bind(subtle);

    // 6a. Wrong passphrase shows inline error and stays locked
    await tab3.elements.get('btn-entry-unlock-saved')!.click();
    tab3.elements.get('unlock-passphrase-input')!.value = 'Wrong-Passphrase-9999!';
    await tab3.elements.get('btn-unlock-single-submit')!.click();
    await flush(12);
    assert.equal(tab3.elements.get('vault-state-pill')!.textContent, 'Locked (Offline)', 'Single unlock wrong passphrase stays locked');
    assert.match(tab3.elements.get('unlock-single-error')!.textContent, /VAULT_UNLOCK_FAILED|Wrong passphrase/i);

    // 6b. Cancelled delayed unlock MUST NOT unlock the wallet once decrypt resolves!
    let releaseCancelledDecrypt!: () => void;
    let signalCancelledDecryptStarted!: () => void;
    const cancelledGate = new Promise<void>((r) => { releaseCancelledDecrypt = r; });
    const cancelledStarted = new Promise<void>((r) => { signalCancelledDecryptStarted = r; });
    try {
      Object.defineProperty(subtle, 'decrypt', {
        configurable: true,
        value: async (...args: Parameters<typeof origDecrypt>) => {
          signalCancelledDecryptStarted();
          await cancelledGate;
          return origDecrypt(...args);
        },
      });
      tab3.elements.get('unlock-passphrase-input')!.value = pass2;
      const inflightCancel = tab3.elements.get('btn-unlock-single-submit')!.click();
      await cancelledStarted;
      await tab3.elements.get('btn-unlock-single-cancel')!.click();
      releaseCancelledDecrypt();
      await inflightCancel;
      await flush(12);
      assert.equal(tab3.elements.get('vault-state-pill')!.textContent, 'Locked (Offline)', 'Cancelled delayed single-unlock MUST stay locked');
    } finally {
      if (origDecryptDesc) Object.defineProperty(subtle, 'decrypt', origDecryptDesc);
      else Reflect.deleteProperty(subtle, 'decrypt');
    }

    // 6c. Lock occurring DURING slow single-unlock MUST invalidate late decrypt!
    let releaseLockDecrypt!: () => void;
    let signalLockDecryptStarted!: () => void;
    const lockGate = new Promise<void>((r) => { releaseLockDecrypt = r; });
    const lockStarted = new Promise<void>((r) => { signalLockDecryptStarted = r; });
    try {
      Object.defineProperty(subtle, 'decrypt', {
        configurable: true,
        value: async (...args: Parameters<typeof origDecrypt>) => {
          signalLockDecryptStarted();
          await lockGate;
          return origDecrypt(...args);
        },
      });
      await tab3.elements.get('btn-entry-unlock-saved')!.click();
      tab3.elements.get('unlock-passphrase-input')!.value = pass2;
      const inflightLock = tab3.elements.get('btn-unlock-single-submit')!.click();
      await lockStarted;
      await tab3.elements.get('btn-lock-vault')!.click();
      releaseLockDecrypt();
      await inflightLock;
      await flush(12);
      assert.equal(tab3.elements.get('vault-state-pill')!.textContent, 'Locked (Offline)', 'Lock during slow unlock MUST prevent late decrypt from opening wallet');
    } finally {
      if (origDecryptDesc) Object.defineProperty(subtle, 'decrypt', origDecryptDesc);
      else Reflect.deleteProperty(subtle, 'decrypt');
    }

    // 6d. Sibling-tab active-wallet switch occurring DURING slow single-unlock MUST invalidate late decrypt!
    let releaseSwitchRaceDecrypt!: () => void;
    let signalSwitchRaceDecryptStarted!: () => void;
    const switchRaceGate = new Promise<void>((r) => { releaseSwitchRaceDecrypt = r; });
    const switchRaceStarted = new Promise<void>((r) => { signalSwitchRaceDecryptStarted = r; });
    try {
      Object.defineProperty(subtle, 'decrypt', {
        configurable: true,
        value: async (...args: Parameters<typeof origDecrypt>) => {
          signalSwitchRaceDecryptStarted();
          await switchRaceGate;
          return origDecrypt(...args);
        },
      });
      await tab3.elements.get('btn-entry-unlock-saved')!.click();
      tab3.elements.get('unlock-passphrase-input')!.value = pass2;
      const inflightSwitchRace = tab3.elements.get('btn-unlock-single-submit')!.click();
      await switchRaceStarted;
      // Sibling Tab 1 switches active wallet to Wallet 1 while Tab 3 is mid-decrypt of Wallet 2!
      tab1.activate();
      await tab1.rowButtons(wallet1Id, 'switch').click();
      await tab1.elements.get('btn-confirm-switch-wallet')!.click();
      await new Promise((r) => setTimeout(r, 80));
      tab3.activate();
      releaseSwitchRaceDecrypt();
      await inflightSwitchRace;
      await flush(14);
      assert.equal(tab3.elements.get('vault-state-pill')!.textContent, 'Locked (Offline)', 'Sibling-tab switch during slow unlock MUST prevent late decrypt from opening old wallet');
    } finally {
      if (origDecryptDesc) Object.defineProperty(subtle, 'decrypt', origDecryptDesc);
      else Reflect.deleteProperty(subtle, 'decrypt');
    }
    // Switch back to Wallet 2 for delayed success test!
    tab1.activate();
    await tab1.rowButtons(wallet2Id, 'switch').click();
    await tab1.elements.get('btn-confirm-switch-wallet')!.click();
    await new Promise((r) => setTimeout(r, 80));
    tab3.activate();

    // 6e. Delayed valid unlock (140ms > old 50ms timeout) MUST await real unlock cleanly and open Wallet 2!
    try {
      Object.defineProperty(subtle, 'decrypt', {
        configurable: true,
        value: async (...args: Parameters<typeof origDecrypt>) => {
          await new Promise((r) => setTimeout(r, 140));
          return origDecrypt(...args);
        },
      });
      await tab3.elements.get('btn-entry-unlock-saved')!.click();
      tab3.elements.get('unlock-passphrase-input')!.value = pass2;
      await tab3.elements.get('btn-unlock-single-submit')!.click();
      assert.equal(tab3.elements.get('vault-state-pill')!.textContent, 'Unlocked & Online', 'Delayed single-unlock MUST await full decrypt');
      assert.equal(tab3.elements.get('unlock-single-panel')!.hidden, true, 'Single unlock panel closes after delayed success');
      assert.equal(tab3.elements.get('active-dedicated-addr')!.textContent, acct2);
    } finally {
      if (origDecryptDesc) Object.defineProperty(subtle, 'decrypt', origDecryptDesc);
      else Reflect.deleteProperty(subtle, 'decrypt');
    }

    // Verify original Wallet 1 backup file STILL verifies cleanly against Wallet 1 even when Wallet 2 is active,
    // and STILL rejects when verified against Wallet 2 (different wallet after reload)!
    chainAuthorityMode = 'valid';
    await tab3.rowButtons(wallet2Id, 'verify').click();
    tab3.elements.get('one-file-verify-input')!.files = [{ name: 'legacy1.aos-vault.json', text: async () => backupFile1 }];
    tab3.elements.get('one-file-verify-pass')!.value = pass1;
    await tab3.elements.get('btn-one-file-verify-run')!.click();
    await flush(14);
    assert.match(tab3.elements.get('one-file-verify-status')!.textContent, /BACKUP_WALLET_MISMATCH/, 'Wallet 1 backup MUST be rejected when verified against active Wallet 2 after reload');

    await tab3.rowButtons(wallet1Id, 'verify').click();
    tab3.elements.get('one-file-verify-input')!.files = [{ name: 'legacy1.aos-vault.json', text: async () => backupFile1 }];
    tab3.elements.get('one-file-verify-pass')!.value = pass1;
    await tab3.elements.get('btn-one-file-verify-run')!.click();
    await new Promise((r) => setTimeout(r, 60));
    tab3.activate();
    assert.match(tab3.elements.get('one-file-verify-status')!.textContent, /Verified \(exact file SHA-256/, 'Original unmodified Wallet 1 backup MUST remain usable after reload even while Wallet 2 is active');

    const bindRes = await tab3.fakeWin.dispatchMessage({
      channel: 'agent-os-wallet-signer/v1',
      requestId: 'req_tab3_bind',
      type: 'BIND_SESSION_GRANT',
      payload: {
        pairingChallenge: 'ch_mw_1',
        policyDigest: 'pol_w2',
        maxPerOrderMicroCcd: '5000000',
        grantExpiresAtSec: Math.floor(Date.now() / 1000) + 600,
      },
    });
    assert.equal(bindRes?.ok, true, 'Tab 3 grant bound on Wallet 2');

    // Switch to Wallet 3 in Tab 1 -> Tab 3 receives ACTIVE_WALLET_SWITCHED and locks!
    tab1.activate();
    await tab1.rowButtons(wallet3Id, 'switch').click();
    await tab1.elements.get('btn-confirm-switch-wallet')!.click();
    await new Promise((r) => setTimeout(r, 80));
    tab3.activate();
    assert.equal(tab3.elements.get('vault-state-pill')!.textContent, 'Locked (Offline)', 'Sibling Tab 3 MUST lock after committed active-wallet switch in Tab 1');
    const tab3Status = await tab3.fakeWin.dispatchMessage({
      channel: 'agent-os-wallet-signer/v1',
      requestId: 'req_tab3_status_after_switch',
      type: 'GET_STATUS',
    });
    assert.equal(tab3Status?.payload?.unlocked, false, 'Sibling Tab 3 unlocked state MUST be false after committed switch');
    tab2.cleanup();
    tab3.cleanup();
    tab1.activate();
    console.log('  [PASS] 38.0.3-6: Reload loads authoritative active wallet (not primary_v1) & committed switch locks sibling tab + revokes grants');

    // -------------------------------------------------------------------------
    // 7. Real UI: Confirmed Removal + Cancel + Last-Wallet Guard + Reload stays empty (no v1 resurrection!)
    // -------------------------------------------------------------------------
    // Cancel removal of Wallet 1 keeps all 3 wallets
    await tab1.rowButtons(wallet1Id, 'remove').click();
    assert.equal(tab1.elements.get('remove-wallet-dialog')!.hidden, false);
    await tab1.elements.get('btn-cancel-remove-wallet')!.click();
    assert.equal(sharedIdb.stores.get('wallets')!.size, 3);

    // Confirm removal of Wallet 1 & Wallet 2
    await tab1.rowButtons(wallet1Id, 'remove').click();
    await tab1.elements.get('btn-confirm-remove-wallet')!.click();
    await flush(14);
    assert.equal(
      sharedIdb.stores.get('wallets')!.size,
      2,
      `Remove failed: err=${tab1.elements.get('remove-wallet-error')!.textContent} status=${tab1.elements.get('multi-wallet-status')!.textContent}`,
    );

    await tab1.rowButtons(wallet2Id, 'remove').click();
    await tab1.elements.get('btn-confirm-remove-wallet')!.click();
    await flush(14);
    assert.equal(sharedIdb.stores.get('wallets')!.size, 1);

    // Removing the LAST wallet (Wallet 3): confirm button starts disabled until explicit checkbox is checked!
    await tab1.rowButtons(wallet3Id, 'remove').click();
    assert.equal(tab1.elements.get('remove-last-wallet-guard')!.hidden, false, 'Last-wallet guard visible');
    assert.equal(tab1.elements.get('btn-confirm-remove-wallet')!.disabled, true, 'Confirm button disabled before checkbox');
    tab1.elements.get('chk-confirm-remove-last-wallet')!.checked = true;
    await tab1.elements.get('chk-confirm-remove-last-wallet')!.dispatch('change');
    assert.equal(tab1.elements.get('btn-confirm-remove-wallet')!.disabled, false, 'Confirm button enabled after checkbox');
    await tab1.elements.get('btn-confirm-remove-wallet')!.click();
    await flush(16);
    assert.equal(sharedIdb.stores.get('wallets')!.size, 0);
    assert.equal(sharedIdb.stores.get('meta')!.get('activeWalletId'), null);

    // Reload after removing last wallet: MUST stay empty (legacy primary_v1 preserved but NOT resurrected!)
    const tabAfterEmpty = await mountTab();
    assert.equal(tabAfterEmpty.elements.get('entry-first-visit')!.hidden, false, 'Reload after removing last wallet shows first-visit empty state');
    assert.equal(sharedIdb.stores.get('wallets')!.size, 0);
    assert.ok(sharedIdb.stores.get('vault')!.get('primary_v1'), 'Legacy primary_v1 remains preserved for migration/rollback');
    tabAfterEmpty.cleanup();
    tab1.cleanup();
    console.log('  [PASS] 38.0.3-7: Real UI confirmed removal, last-wallet checkbox guard & clean reload verified');

    // J04. Keep these flows separate from the fixture-based tests above.
    // Use the actual download, including its ending newline. Only reset the fake profile.
    const failures: string[] = [];
    const expectJ04 = (ok: boolean, message: string) => {
      console.log('  [' + (ok ? 'PASS' : 'FAIL') + '] J04 ' + message);
      if (!ok) failures.push(message);
    };
    const freshProfile = (migrate = false) => {
      for (const store of sharedIdb.stores.values()) store.clear();
      if (migrate) sharedIdb.stores.get('vault')!.set('primary_v1', structuredClone(legacyEnv1));
    };
    type RecoveryTab = Awaited<ReturnType<typeof mountTab>>;
    const currentId = (): string => sharedIdb.stores.get('meta')!.get('activeWalletId');
    freshProfile(true);
    chainAuthorityMode = 'valid';
    const source = await mountTab();
    await source.rowButtons(currentId(), 'backup').click();
    await flush(12);
    const exportText = source.downloadedTexts[0];
    assert.ok(exportText, 'Missing synthetic wallet download');
    const backup = new File([exportText], 'prior.aos-vault.json', { type: 'application/json' });
    const expectedDigest = createHash('sha256').update(new Uint8Array(await backup.arrayBuffer())).digest('hex');
    const selectBackup = async (tab: RecoveryTab) => {
      await tab.elements.get('tab-restore-file')!.click();
      const input = tab.elements.get('restore-backup-file')!;
      input.files = [backup];
      await input.dispatch('change');
      tab.elements.get('restore-file-passphrase')!.value = pass1;
    };
    const restoreFile = async (tab: RecoveryTab) => {
      await selectBackup(tab);
      await tab.elements.get('btn-confirm-restore')!.click();
      await flush(16);
    };
    const verifyFile = async (tab: RecoveryTab, selected = backup) => {
      await tab.rowButtons(currentId(), 'verify').click();
      const input = tab.elements.get('one-file-verify-input')!;
      input.files = [selected];
      await input.dispatch('change');
      tab.elements.get('one-file-verify-pass')!.value = pass1;
      await tab.elements.get('btn-one-file-verify-run')!.click();
      await flush(16);
    };
    await verifyFile(source);
    assert.match(source.elements.get('returning-backup-badge')!.textContent, /exact file.*chain authority/i);
    source.cleanup();
    const returning = await mountTab();
    await returning.elements.get('btn-entry-unlock-saved')!.click();
    returning.elements.get('unlock-passphrase-input')!.value = pass1;
    await returning.elements.get('btn-unlock-single-submit')!.click();
    await flush(16);
    expectJ04(returning.elements.get('section-backup')!.hidden && !returning.elements.get('section-active')!.hidden,
      'Fully verified legacy wallet unlocks after reload without another backup');
    returning.cleanup();

    const same = await mountTab();
    const oldId = currentId();
    await restoreFile(same);
    expectJ04(same.elements.get('restore-replace-confirm-box')!.hidden && currentId() === oldId &&
      sharedIdb.stores.get('wallets')!.size === 1,
      'Matching restore keeps one wallet without a replacement prompt');
    same.cleanup();

    freshProfile();
    const clean = await mountTab();
    await restoreFile(clean);
    const expectedRecord = currentId() + ':' + expectedDigest;
    const getRecords = () => sharedIdb.stores.get('backup_verifications')!;
    expectJ04(getRecords().has(expectedRecord), 'Restore records the exact downloaded bytes');
    await verifyFile(clean);
    expectJ04(getRecords().size === 1 && getRecords().has(expectedRecord),
      'Restore and Verify agree on one record for one file');
    clean.cleanup();

    freshProfile();
    const choice = await mountTab();
    await selectBackup(choice);
    await choice.elements.get('tab-restore-words')!.click();
    choice.elements.get('wallet-passphrase')!.value = pass1;
    choice.elements.get('restore-input')!.value = '';
    await choice.elements.get('btn-confirm-restore')!.click();
    await flush(16);
    expectJ04(!currentId() && sharedIdb.stores.get('wallets')!.size === 0,
      'Empty recovery-words form cannot submit a previously selected file');
    choice.cleanup();

    freshProfile();
    chainAuthorityMode = 'unavailable';
    const offline = await mountTab();
    await restoreFile(offline);
    const saved = sharedIdb.stores.get('wallets')!.get(currentId());
    expectJ04(!saved?.envelope?.publicMetadata?.backupVerified &&
      offline.elements.get('section-active')!.hidden,
      'Pending chain check keeps a legacy unverified backup out of the active payer view');
    offline.cleanup();
    // Repeat the pending-authority case via the separate post-import confirmation handler.
    freshProfile(true);
    const imported = await mountTab();
    await imported.elements.get('btn-entry-unlock-saved')!.click();
    imported.elements.get('unlock-passphrase-input')!.value = pass1;
    await imported.elements.get('btn-unlock-single-submit')!.click();
    await flush(16);
    await imported.elements.get('btn-download-post-import-backup')!.click();
    await flush(12);
    const postImportText = imported.downloadedTexts[0];
    assert.ok(postImportText, 'Missing synthetic post-import download');
    const postFile = imported.elements.get('post-import-verify-file')!;
    postFile.files = [new File([postImportText], 'post.aos-vault.json', { type: 'application/json' })];
    await postFile.dispatch('change');
    await imported.elements.get('btn-confirm-post-import-backup')!.click();
    await flush(16);
    const afterPost = sharedIdb.stores.get('wallets')!.get(currentId());
    expectJ04(!!afterPost && !afterPost.envelope.publicMetadata.backupVerified &&
      imported.elements.get('section-active')!.hidden &&
      Array.from(getRecords().values()).every((r) => r.verificationStatus !== 'verified_full'),
      'Post-import confirmation also stays inactive while chain authority is pending');

    // Extended J04 checks:
    // A. Grant binding MUST fail closed while chain authority is pending; reload preserves pending state;
    //    rejected/404 authority retry stays inactive; valid chain authority retry transitions cleanly to active!
    const pendingGrantReply = await imported.fakeWin.dispatchMessage({
      channel: 'agent-os-wallet-signer/v1',
      requestId: 'req_pending_grant_deny',
      type: 'BIND_SESSION_GRANT',
      payload: {
        pairingChallenge: 'ch_mw_1',
        policyDigest: 'pol_pending',
        maxPerOrderMicroCcd: '5000000',
        grantExpiresAtSec: Math.floor(Date.now() / 1000) + 600,
      },
    });
    expectJ04(pendingGrantReply?.ok === false && pendingGrantReply?.payload?.code === 'AUTHORITY_PENDING',
      'Unavailable chain authority never confers a signing grant');
    imported.cleanup();

    // Reload while still pending -> unlock -> stays in authority-pending view, NOT active!
    const reloadPending = await mountTab();
    await reloadPending.elements.get('btn-entry-unlock-saved')!.click();
    reloadPending.elements.get('unlock-passphrase-input')!.value = pass1;
    await reloadPending.elements.get('btn-unlock-single-submit')!.click();
    await flush(16);
    expectJ04(!reloadPending.elements.get('section-authority-pending')!.hidden &&
      reloadPending.elements.get('section-active')!.hidden,
      'Reloaded pending wallet stays inactive until chain authority is confirmed');

    // Retry with 404/not_found -> stays inactive fail-closed!
    chainAuthorityMode = 'not_found';
    await reloadPending.elements.get('btn-retry-authority')!.click();
    await flush(14);
    expectJ04(reloadPending.elements.get('section-active')!.hidden &&
      /ACCOUNT_NOT_FOUND_ON_NETWORK/i.test(reloadPending.elements.get('authority-pending-status')!.textContent),
      'Rejected/404 authority retry stays inactive fail-closed');

    // Retry with valid 1/1 chain authority -> transitions cleanly from pending to confirmed without creating duplicate records!
    const verCountBeforeRetry = getRecords().size;
    chainAuthorityMode = 'valid';
    await reloadPending.elements.get('btn-retry-authority')!.click();
    await flush(16);
    expectJ04(reloadPending.elements.get('section-authority-pending')!.hidden &&
      !reloadPending.elements.get('section-active')!.hidden &&
      getRecords().size === verCountBeforeRetry &&
      Array.from(getRecords().values()).some((r) => r.verificationStatus === 'verified_full'),
      'Retry transitions pending authority to confirmed active payer with one record');
    reloadPending.cleanup();

    // B. Method switching in BOTH directions (`words -> file` as well as `file -> words`):
    //    Enter 24-word text, switch to Encrypted backup file with no file selected -> MUST NOT submit words!
    freshProfile();
    const reverseChoice = await mountTab();
    await reverseChoice.elements.get('tab-restore-words')!.click();
    assert.equal(reverseChoice.elements.get('setup-new-passphrase-row')!.hidden, false, 'Words tab shows new-password fields');
    reverseChoice.elements.get('restore-input')!.value = 'abandon '.repeat(23) + 'art';
    reverseChoice.elements.get('wallet-passphrase')!.value = pass1;
    await reverseChoice.elements.get('tab-restore-file')!.click();
    assert.equal(reverseChoice.elements.get('setup-new-passphrase-row')!.hidden, true, 'File tab hides new-password fields');
    assert.equal(reverseChoice.elements.get('restore-input')!.value, '', 'Switching words -> file clears inactive words input');
    reverseChoice.elements.get('restore-file-passphrase')!.value = pass1;
    await reverseChoice.elements.get('btn-confirm-restore')!.click();
    await flush(14);
    expectJ04(!currentId() && sharedIdb.stores.get('wallets')!.size === 0 &&
      /Select your \.aos-vault\.json/i.test(reverseChoice.elements.get('restore-file-error')!.textContent),
      'Empty encrypted-file form cannot submit previously entered recovery words');

    // C. Encrypted-file restore single-passphrase UX: masked context preview, wrong-passphrase retains file,
    //    returns focus to `#restore-file-passphrase`, announces inline alert, and succeeds on immediate retry!
    const fileInput = reverseChoice.elements.get('restore-backup-file')!;
    fileInput.files = [backup];
    await fileInput.dispatch('change');
    await flush(8);
    expectJ04(!reverseChoice.elements.get('restore-file-context')!.hidden &&
      reverseChoice.elements.get('restore-file-context-network')!.textContent.includes('Testnet') &&
      reverseChoice.elements.get('restore-file-context-addr')!.textContent.includes(acct1.slice(0, 10)),
      'Encrypted-file restore displays masked account & network context');
    const restorePassInput = reverseChoice.elements.get('restore-file-passphrase')!;
    restorePassInput.focused = false;
    restorePassInput.value = 'Wrong-Passphrase-Retry!2026';
    await reverseChoice.elements.get('btn-confirm-restore')!.click();
    await flush(14);
    expectJ04(fileInput.files.length === 1 &&
      restorePassInput.focused === true &&
      /VAULT_UNLOCK_FAILED/i.test(reverseChoice.elements.get('restore-file-error')!.textContent) &&
      !currentId(),
      'Wrong passphrase retains file, returns focus to passphrase input, and announces inline alert');
    // Immediate retry with correct passphrase (without re-selecting the file!) succeeds!
    restorePassInput.value = pass1;
    await reverseChoice.elements.get('btn-confirm-restore')!.click();
    await flush(16);
    expectJ04(Boolean(currentId()) && !reverseChoice.elements.get('section-active')!.hidden,
      'Immediate retry after wrong passphrase succeeds using retained file');

    // D. Add Separate of identical matching wallet retains existing wallet ID with zero duplicates!
    const keptWalletId = currentId();
    await reverseChoice.elements.get('btn-add-separate-wallet')!.click();
    await selectBackup(reverseChoice);
    await reverseChoice.elements.get('btn-confirm-restore')!.click();
    await flush(16);
    expectJ04(currentId() === keptWalletId && sharedIdb.stores.get('wallets')!.size === 1,
      'Add Separate of matching wallet retains existing wallet ID with zero duplicate');
    reverseChoice.cleanup();

    // Cancelling Add while the proxy is still responding must end the submitted operation.
    // The same file would otherwise be handled as an ordinary restore of the active wallet.
    for (const sameWallet of [true, false]) {
      freshProfile(true);
      chainAuthorityMode = 'valid';
      const adding = await mountTab();
      const initialId = currentId();
      const beforeRevision = sharedIdb.stores.get('meta')!.get('registryRevision');
      await adding.elements.get('btn-add-separate-wallet')!.click();
      const picker = adding.elements.get('restore-backup-file')!;
      picker.files = [sameWallet ? backup : new File([backupFile2], 'other.aos-vault.json')];
      await picker.dispatch('change');
      adding.elements.get('restore-file-passphrase')!.value = sameWallet ? pass1 : pass2;
      let cancelled = false;
      beforeAuthorityResponse = async () => {
        await adding.elements.get('btn-cancel-add-separate')!.click();
        cancelled = true;
      };
      await adding.elements.get('btn-confirm-restore')!.click();
      await flush(16);
      expectJ04(cancelled && currentId() === initialId && getRecords().size === 0 &&
        sharedIdb.stores.get('meta')!.get('registryRevision') === beforeRevision &&
        sharedIdb.stores.get('wallets')!.size === 1 &&
        adding.elements.get('section-active')!.hidden &&
        adding.elements.get('restore-replace-confirm-box')!.hidden &&
        /cancelled/i.test(adding.elements.get('setup-status')!.textContent),
        'Cancel during Add keeps the wallet locked and unchanged on a late reply (' +
          (sameWallet ? 'matching file' : 'different file') + ')');
      adding.cleanup();
    }

    // File.text() removes a UTF-8 byte order mark. Compare against the bytes on disk.
    freshProfile();
    const bytesTab = await mountTab();
    const withBom = new File([new Uint8Array([0xef, 0xbb, 0xbf]), backup], 'with-bom.aos-vault.json');
    const bomHash = createHash('sha256').update(new Uint8Array(await withBom.arrayBuffer())).digest('hex');
    assert.notEqual(bomHash, expectedDigest);
    await bytesTab.elements.get('tab-restore-file')!.click();
    const bomPicker = bytesTab.elements.get('restore-backup-file')!;
    bomPicker.files = [withBom];
    await bomPicker.dispatch('change');
    bytesTab.elements.get('restore-file-passphrase')!.value = pass1;
    await bytesTab.elements.get('btn-confirm-restore')!.click();
    await flush(16);
    const prefix = currentId() + ':';
    expectJ04(getRecords().size === 1 && getRecords().has(prefix + bomHash),
      'Restore records all original UTF-8 bytes including the byte order mark');
    await verifyFile(bytesTab, withBom);
    const sameFileRechecked = getRecords().size === 1 && getRecords().has(prefix + bomHash);
    await verifyFile(bytesTab);
    expectJ04(sameFileRechecked && getRecords().size === 2 && getRecords().has(prefix + bomHash) && getRecords().has(prefix + expectedDigest),
      'Verify distinguishes the original download from its BOM-prefixed copy');
    bytesTab.cleanup();

    freshProfile(true);
    chainAuthorityMode = 'unavailable';
    const pendingDuplicate = await mountTab();
    await pendingDuplicate.elements.get('btn-entry-restore-or-add')!.click();
    await restoreFile(pendingDuplicate);
    expectJ04(getRecords().size === 1 && Array.from(getRecords().values())[0].authorityStatus === 'pending' &&
      /pending/i.test(pendingDuplicate.elements.get('setup-status')!.textContent) &&
      pendingDuplicate.elements.get('section-active')!.hidden,
      'Matching Add reports pending authority when the account service is unavailable');
    pendingDuplicate.cleanup();

    assert.equal(failures.length, 0, 'Unresolved J04 cases\n' + failures.join('\n'));
  } finally {
    (globalThis as any).BroadcastChannel = origBC;
    (URL as any).createObjectURL = origCreateObjectURL;
    (URL as any).revokeObjectURL = origRevokeObjectURL;
    (globalThis as any).setInterval = origSetInterval;
    rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('FAIL verify-phase38-multi-wallet:', err);
  process.exit(1);
});
