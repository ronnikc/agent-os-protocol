// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * PR #653 Release-Review Regression Gate (P0 Wallet Lock & Vault Staging + P1 Marketplace/Lobby/Wallet UX).
 *
 * Executes the REAL production browser ESM controllers (`apps/wallet-signer/public/app.js`,
 * `apps/website/marketplace/app.js`, and `apps/website/shared/wallet-session.js`) in an isolated
 * Node + WebCrypto + IndexedDB + DOM harness with zero external test dependencies.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as ccdSdk from '@concordium/web-sdk';

const ROOT = resolve(process.cwd());
const reviewFailures: string[] = [];

// ---------------------------------------------------------------------------
// Minimal deterministic DOM + Storage + IndexedDB Harness (zero external deps)
// ---------------------------------------------------------------------------
class FakeElement {
  id: string;
  tagName: string;
  value = '';
  checked = false;
  disabled = false;
  hidden = false;
  textContent = '';
  innerHTML = '';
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
  classList = {
    toggle: (_cls: string, _force?: boolean) => {},
  };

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

  remove(): void {
    if (this.parentNode) {
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    }
  }

  closest(_sel: string): FakeElement | null {
    return null;
  }

  querySelectorAll(sel: string): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (node: FakeElement) => {
      for (const ch of node.children) {
        if (sel === 'input[data-word-idx]' && ch.tagName === 'INPUT' && ch.dataset.wordIdx !== undefined) {
          out.push(ch);
        }
        walk(ch);
      }
    };
    walk(this);
    return out;
  }
}

class FakeStorage {
  private map = new Map<string, string>();
  getItem(k: string): string | null {
    return this.map.has(k) ? this.map.get(k)! : null;
  }
  setItem(k: string, v: string): void {
    this.map.set(k, String(v));
  }
  removeItem(k: string): void {
    this.map.delete(k);
  }
  clear(): void {
    this.map.clear();
  }
}

class FakeIndexedDB {
  stores = new Map<string, Map<string, any>>();
  failNextPut = false;
  abortNextVaultPut = false;
  txCount = 0;
  private lastKnownActiveId: string | null = null;

  getActiveWalletEnvelope(): any {
    const activeId = this.stores.get('meta')?.get('activeWalletId');
    if (!activeId) return undefined;
    this.lastKnownActiveId = activeId;
    return this.stores.get('wallets')?.get(activeId)?.envelope;
  }

  setActiveWalletEnvelope(env: any): void {
    if (!this.stores.has('meta')) this.stores.set('meta', new Map());
    if (!this.stores.has('wallets')) this.stores.set('wallets', new Map());
    const meta = this.stores.get('meta')!;
    const wallets = this.stores.get('wallets')!;
    let activeId = meta.get('activeWalletId');
    if (!activeId) {
      activeId = this.lastKnownActiveId || 'wlt_fixture_primary';
      meta.set('activeWalletId', activeId);
    }
    const existing = wallets.get(activeId) || {
      walletId: activeId,
      label: 'Primary Agent Wallet',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      lastVerifiedAt: null,
      lastVerification: null,
    };
    wallets.set(activeId, { ...existing, updatedAt: new Date().toISOString(), envelope: structuredClone(env) });
    meta.set('registryRevision', Number(meta.get('registryRevision') || 0) + 1);
  }

  clearActiveWallet(): void {
    const current = this.stores.get('meta')?.get('activeWalletId');
    if (current) this.lastKnownActiveId = current;
    this.stores.get('meta')?.set('activeWalletId', null);
    this.stores.get('wallets')?.clear();
    this.stores.get('vault')?.delete('primary_v1');
    this.stores.get('meta')?.set('v1Migrated', true);
    this.stores.get('meta')?.set('registryRevision', Number(this.stores.get('meta')?.get('registryRevision') || 0) + 1);
  }

  open(_name: string, _ver?: number): any {
    const req: any = {};
    const stores = this.stores;
    const self = this;
    queueMicrotask(() => {
      const db = {
        objectStoreNames: {
          contains: (s: string) => stores.has(s),
        },
        createObjectStore: (s: string) => {
          if (!stores.has(s)) stores.set(s, new Map());
        },
        transaction: (storeNames: string | string[], mode: string) => {
          self.txCount += 1;
          const names = Array.isArray(storeNames) ? storeNames : [storeNames];
          for (const s of names) {
            if (!stores.has(s)) stores.set(s, new Map());
          }
          // True atomic rollback snapshot across all participating stores!
          const snapshot = new Map<string, Map<string, any>>();
          if (mode === 'readwrite') {
            for (const s of names) {
              snapshot.set(s, new Map(Array.from(stores.get(s)!.entries()).map(([k, v]) => [k, structuredClone(v)])));
            }
          }
          let aborted = false;
          let completed = false;
          let pendingReqs = 0;
          let completionScheduled = false;

          const rollback = () => {
            if (mode !== 'readwrite') return;
            for (const [s, saved] of snapshot.entries()) {
              stores.set(s, saved);
            }
          };

          const maybeComplete = () => {
            if (aborted || completed || completionScheduled || pendingReqs > 0) return;
            completionScheduled = true;
            queueMicrotask(() => {
              completionScheduled = false;
              if (aborted || completed || pendingReqs > 0) return;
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
              queueMicrotask(() => {
                tx.onabort?.();
              });
            },
            objectStore: (name: string) => {
              const targetName = name || names[0];
              if (!stores.has(targetName)) stores.set(targetName, new Map());
              const getMap = () => stores.get(targetName)!;
              return {
                get: (key: string) => {
                  const r: any = {};
                  pendingReqs += 1;
                  queueMicrotask(() => {
                    pendingReqs -= 1;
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
                  pendingReqs += 1;
                  queueMicrotask(() => {
                    pendingReqs -= 1;
                    if (aborted) return;
                    const map = getMap();
                    r.result = Array.from(map.values()).map((v) => structuredClone(v));
                    r.onsuccess?.();
                    maybeComplete();
                  });
                  return r;
                },
                put: (val: any, key: string) => {
                  const r: any = {};
                  pendingReqs += 1;
                  queueMicrotask(() => {
                    pendingReqs -= 1;
                    if (aborted) return;
                    if ((targetName === 'wallets' || key === 'primary_v1') && self.abortNextVaultPut) {
                      self.abortNextVaultPut = false;
                      tx.abort();
                      return;
                    }
                    if (self.failNextPut) {
                      self.failNextPut = false;
                      aborted = true;
                      rollback();
                      tx.error = new Error('SIMULATED_IDB_WRITE_INTERRUPTED');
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
                  pendingReqs += 1;
                  queueMicrotask(() => {
                    pendingReqs -= 1;
                    if (aborted) return;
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

function flushMicrotasks(ticks = 12): Promise<void> {
  return new Promise((resolveDone) => {
    let n = 0;
    const step = () => {
      n += 1;
      if (n >= ticks) resolveDone();
      else setTimeout(step, 5);
    };
    step();
  });
}

// ---------------------------------------------------------------------------
// 1. P0 #1 + P0 #2 + P1 #5: Real `apps/wallet-signer/public/app.js` tests
// ---------------------------------------------------------------------------
async function testWalletSignerP0AndP1(tempDir: string): Promise<void> {
  const walletAppSrc = readFileSync(join(ROOT, 'apps/wallet-signer/public/app.js'), 'utf8');
  const sdkUrl = pathToFileURL(join(ROOT, 'apps/wallet-signer/public/vendor/concordium-wallet-sdk.mjs')).href;
  const coreUrl = pathToFileURL(join(ROOT, 'apps/wallet-signer/public/wallet-core.js')).href;

  // Use a faster PBKDF2 iteration wrapper ONLY in the test copy? No — keep real wallet-core.js!
  // Let's keep wallet-core.js 100% unmodified so real AES-256-GCM + PBKDF2 runs end-to-end.
  const rewrittenWalletSrc = walletAppSrc
    .replace("'/vendor/concordium-wallet-sdk.mjs'", JSON.stringify(sdkUrl))
    .replace("'/wallet-core.js'", JSON.stringify(coreUrl));

  const ownerAddr = ccdSdk.AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, (_, i) => (i + 17) & 0xff).buffer).address;
  const acctA = ccdSdk.AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, (_, i) => (i + 41) & 0xff).buffer).address;
  const acctB = ccdSdk.AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, (_, i) => (i + 83) & 0xff).buffer).address;
  const merchantAddr = ccdSdk.AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, (_, i) => (i + 123) & 0xff).buffer).address;
  const keyA = '11'.repeat(32);
  const keyB = '22'.repeat(32);
  const vendorSdk = await import(sdkUrl);
  const walletCore = await import(coreUrl);
  const pubA = walletCore.bytesToHex(await vendorSdk.getEd25519PublicKeyAsync(walletCore.hexToBytes(keyA)));
  const pubB = walletCore.bytesToHex(await vendorSdk.getEd25519PublicKeyAsync(walletCore.hexToBytes(keyB)));
  const passA = 'AccountA-StrongPassphrase!2026';
  const passB = 'AccountB-StrongPassphrase!2026';

  const sharedIdb = new FakeIndexedDB();
  let runSeq = 0;

  async function mountWalletInstance(opts: { delayVerifyProof?: () => Promise<void> } = {}) {
    runSeq += 1;
    const elements = new Map<string, FakeElement>();
    const makeEl = (id: string, tag = 'div') => {
      const el = new FakeElement(tag, id);
      elements.set(id, el);
      return el;
    };

    const elementIds: Array<[string, string]> = [
      ['vault-state-pill', 'span'],
      ['connected-grant-banner', 'div'],
      ['section-setup', 'section'],
      ['wallet-network', 'select'],
      ['wallet-owner-address', 'input'],
      ['wallet-passphrase', 'input'],
      ['wallet-passphrase-confirm', 'input'],
      ['btn-open-quick-import', 'button'],
      ['btn-unlock-vault', 'button'],
      ['btn-restore-backup', 'button'],
      ['btn-create-vault', 'button'],
      ['quick-import-panel', 'div'],
      ['quick-import-export-file', 'input'],
      ['quick-import-addr', 'input'],
      ['quick-import-key', 'input'],
      ['btn-quick-import-seal', 'button'],
      ['restore-panel', 'div'],
      ['restore-backup-file', 'input'],
      ['restore-input', 'textarea'],
      ['btn-confirm-restore', 'button'],
      ['restore-replace-confirm-box', 'div'],
      ['restore-current-vault', 'code'],
      ['restore-proposed-vault', 'code'],
      ['btn-confirm-restore-replace', 'button'],
      ['btn-cancel-restore-replace', 'button'],
      ['setup-status', 'div'],
      ['section-backup', 'section'],
      ['btn-lock-during-backup', 'button'],
      ['staged-replace-banner', 'div'],
      ['staged-current-vault', 'code'],
      ['staged-proposed-vault', 'code'],
      ['chk-confirm-vault-replace', 'input'],
      ['btn-cancel-staged-switch', 'button'],
      ['backup-mnemonic-box', 'div'],
      ['seed-grid', 'div'],
      ['quiz-row', 'div'],
      ['btn-verify-backup', 'button'],
      ['btn-download-backup', 'button'],
      ['backup-imported-only-box', 'div'],
      ['btn-download-post-import-backup', 'button'],
      ['post-import-verify-file', 'input'],
      ['btn-confirm-post-import-backup', 'button'],
      ['backup-status', 'div'],
      ['section-account', 'section'],
      ['btn-lock-during-account', 'button'],
      ['import-concordium-export-file', 'input'],
      ['import-dedicated-addr', 'input'],
      ['import-dedicated-key', 'input'],
      ['btn-bind-imported-account', 'button'],
      ['ip-select', 'select'],
      ['btn-load-ips', 'button'],
      ['btn-start-ip', 'button'],
      ['ip-identity-status', 'div'],
      ['ip-callback-input', 'input'],
      ['btn-complete-ip', 'button'],
      ['btn-deploy-account', 'button'],
      ['account-status', 'div'],
      ['section-active', 'section'],
      ['btn-toggle-setup-panel', 'button'],
      ['btn-lock-vault', 'button'],
      ['active-dedicated-addr', 'code'],
      ['active-dedicated-pubkey', 'code'],
      ['active-owner-addr', 'code'],
      ['active-recovery-mode', 'code'],
      ['active-dedicated-balance', 'code'],
      ['btn-send-proof-to-launcher', 'button'],
      ['btn-export-backup-active', 'button'],
      ['return-funds-amount', 'input'],
      ['btn-return-funds', 'button'],
      ['active-status', 'div'],
    ];
    for (const [id, tag] of elementIds) makeEl(id, tag);
    elements.get('wallet-network')!.value = 'ccd:testnet';
    elements.get('restore-panel')!.hidden = true;
    elements.get('restore-replace-confirm-box')!.hidden = true;
    elements.get('section-backup')!.hidden = true;
    elements.get('staged-replace-banner')!.hidden = true;
    elements.get('backup-imported-only-box')!.hidden = true;
    elements.get('btn-confirm-post-import-backup')!.disabled = true;
    elements.get('section-account')!.hidden = true;
    elements.get('section-active')!.hidden = true;

    const downloadedTexts: string[] = [];
    const blobRegistry = new Map<string, Blob>();
    const launcherMessages: Array<{ msg: any; origin: string }> = [];
    const winListeners: Record<string, Array<(e: any) => any>> = {};
    const timers: Array<ReturnType<typeof setInterval>> = [];

    const opener = {
      postMessage: (msg: any, origin: string) => {
        launcherMessages.push({ msg, origin });
      },
    };

    const fakeDoc: any = {
      title: 'Wallet',
      head: new FakeElement('head'),
      body: new FakeElement('body'),
      getElementById: (id: string) => elements.get(id) ?? null,
      querySelector: () => null,
      querySelectorAll: (sel: string) => {
        if (sel === '#quiz-row input[data-word-idx]') {
          return elements.get('quiz-row')!.querySelectorAll('input[data-word-idx]');
        }
        return [];
      },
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
        search: `?launcherOrigin=${encodeURIComponent('https://agent-os-protocol.com')}&ownerAddress=${encodeURIComponent(ownerAddr)}&network=ccd%3Atestnet&pairingChallenge=ch_test_1`,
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
        const src = {
          postMessage: (payload: any) => {
            reply = payload;
          },
        };
        // Set event.source === window.opener so privileged ops pass origin+opener guard
        opener.postMessage = (payload: any, targetOrigin: string) => {
          launcherMessages.push({ msg: payload, origin: targetOrigin });
          reply = payload;
        };
        for (const fn of winListeners.message || []) {
          await fn({ origin, source: opener, data });
        }
        return reply;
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
      if (url.includes('/dedicated-payer/verify-proof')) {
        if (opts.delayVerifyProof) await opts.delayVerifyProof();
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, verified: true }),
        };
      }
      if (url.includes('/v1/accBalance/')) {
        const addr = decodeURIComponent(url.split('/v1/accBalance/')[1]);
        const verifyKey = addr === acctB ? pubB : pubA;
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

    (globalThis as any).window = fakeWin;
    (globalThis as any).document = fakeDoc;
    (globalThis as any).indexedDB = sharedIdb;
    (globalThis as any).fetch = fakeFetch;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    let blobIdx = 0;
    (URL as any).createObjectURL = (blob: Blob) => {
      const id = `blob:test-${++blobIdx}`;
      blobRegistry.set(id, blob);
      return id;
    };
    (URL as any).revokeObjectURL = () => {};
    const origSetInterval = globalThis.setInterval;
    const origBC = (globalThis as any).BroadcastChannel;
    const openChannels: Array<{ close: () => void }> = [];
    (globalThis as any).BroadcastChannel = class FakeBroadcastChannel {
      onmessage: ((e: any) => void) | null = null;
      constructor(_name: string) {
        openChannels.push(this);
      }
      postMessage(_msg: any) {}
      close() {}
    };
    (globalThis as any).setInterval = (fn: any, ms: number) => {
      const h = origSetInterval(fn, ms);
      h.unref?.();
      timers.push(h);
      return h;
    };

    const modPath = join(tempDir, `wallet-app-${runSeq}.mjs`);
    writeFileSync(modPath, rewrittenWalletSrc, 'utf8');
    await import(pathToFileURL(modPath).href);
    await flushMicrotasks(10);

    return {
      elements,
      downloadedTexts,
      launcherMessages,
      notifyVaultChange() {
        for (const channel of openChannels) {
          (channel as { onmessage?: (event: unknown) => void }).onmessage?.({
            data: { type: 'PRIMARY_VAULT_UPDATED', tabId: 'fixture-other-tab' },
          });
        }
      },
      fakeWin,
      cleanup: () => {
        for (const t of timers) clearInterval(t);
        for (const c of openChannels) c.close();
        (URL as any).createObjectURL = origCreateObjectURL;
        (URL as any).revokeObjectURL = origRevokeObjectURL;
        (globalThis as any).setInterval = origSetInterval;
        (globalThis as any).BroadcastChannel = origBC;
      },
    };
  }

  // --- P1 #5: Quick Import button disclosure + stale export clearing + ambiguous export rejection ---
  const w1 = await mountWalletInstance();
  try {
    const quickPanel = w1.elements.get('quick-import-panel')!;
    const fileInput = w1.elements.get('quick-import-export-file')!;
    const addrInput = w1.elements.get('quick-import-addr')!;
    const keyInput = w1.elements.get('quick-import-key')!;

    assert.equal(quickPanel.hidden, false, 'P1-5: Quick import panel starts open');
    await w1.elements.get('btn-open-quick-import')!.click();
    assert.equal(quickPanel.hidden, false, 'P1-5: Clicking recommended import button MUST keep panel open (never hide on first click!)');
    assert.equal(fileInput.focused, true, 'P1-5: Clicking recommended import button focuses the file picker');

    // Load valid single-account export
    const validExportA = JSON.stringify({
      type: 'concordium-browser-wallet-account',
      value: {
        address: acctA,
        accountKeys: { keys: { '0': { keys: { '0': { signKey: keyA } } } } },
      },
    });
    fileInput.files = [{ name: 'acctA.export', text: async () => validExportA }];
    await fileInput.dispatch('change');
    assert.equal(addrInput.value, acctA);
    assert.equal(keyInput.value, keyA);

    // Follow with INVALID export -> BOTH stale address and key MUST clear immediately!
    fileInput.files = [{ name: 'bad.export', text: async () => '{"not":"valid"}' }];
    await fileInput.dispatch('change');
    assert.equal(addrInput.value, '', 'P1-5: Invalid export after valid export MUST clear stale address');
    assert.equal(keyInput.value, '', 'P1-5: Invalid export after valid export MUST clear stale signing key');

    // Follow with AMBIGUOUS multi-key export -> MUST reject and keep both empty!
    const ambiguousExport = JSON.stringify({
      value: {
        address: acctA,
        accountKeys: {
          keys: {
            '0': {
              keys: {
                '0': { signKey: keyA },
                '1': { signKey: keyB },
              },
            },
          },
        },
      },
    });
    fileInput.files = [{ name: 'multi.export', text: async () => ambiguousExport }];
    await fileInput.dispatch('change');
    assert.equal(addrInput.value, '', 'P1-5: Ambiguous export MUST NOT populate address');
    assert.equal(keyInput.value, '', 'P1-5: Ambiguous export MUST NOT populate key');
    assert.ok(
      w1.elements.get('setup-status')!.textContent.includes('AMBIGUOUS_EXPORT'),
      'P1-5: Ambiguous export must report AMBIGUOUS_EXPORT',
    );

    // --- P0 #1: Quick Import Account A -> Verify Backup -> Bind Grant -> Lock -> Verify Cleared & Cannot Reopen ---
    fileInput.files = [{ name: 'acctA.export', text: async () => validExportA }];
    await fileInput.dispatch('change');
    w1.elements.get('wallet-passphrase')!.value = passA;
    w1.elements.get('wallet-passphrase-confirm')!.value = passA;
    await w1.elements.get('btn-quick-import-seal')!.click();
    await flushMicrotasks(8);

    // Immediately after staging, BOTH passphrases & key inputs MUST already be cleared!
    assert.equal(w1.elements.get('wallet-passphrase')!.value, '', 'P0-1: Passphrase must clear after quick import');
    assert.equal(w1.elements.get('wallet-passphrase-confirm')!.value, '', 'P0-1: Confirm passphrase must clear after quick import');
    assert.equal(keyInput.value, '', 'P0-1: Signing key input must clear after quick import');
    assert.equal(w1.elements.get('vault-state-pill')!.textContent, 'Post-Import Backup Required');
    assert.equal(sharedIdb.getActiveWalletEnvelope(), undefined, 'P0-2: Unverified quick import must stay staged until backup verified');

    // Download backup for Account A and verify exported file
    await w1.elements.get('btn-download-post-import-backup')!.click();
    await flushMicrotasks(6);
    assert.equal(w1.downloadedTexts.length, 1);
    const backupTextA = w1.downloadedTexts[0];
    w1.elements.get('post-import-verify-file')!.files = [{ name: 'acctA.aos-vault.json', text: async () => backupTextA }];
    await w1.elements.get('btn-confirm-post-import-backup')!.click();
    await flushMicrotasks(8);
    assert.equal(w1.elements.get('vault-state-pill')!.textContent, 'Unlocked & Online');
    assert.equal(sharedIdb.getActiveWalletEnvelope()?.publicMetadata?.dedicatedAccountAddress, acctA);

    // Bind a scoped signing grant while unlocked
    const bindReply = await w1.fakeWin.dispatchMessage({
      channel: 'agent-os-wallet-signer/v1',
      requestId: 'req_bind_1',
      type: 'BIND_SESSION_GRANT',
      payload: {
        pairingChallenge: 'ch_test_1',
        policyDigest: 'pol_digest_a',
        maxPerOrderMicroCcd: '5000000',
        grantExpiresAtSec: Math.floor(Date.now() / 1000) + 600,
      },
    });
    assert.equal(bindReply?.ok, true, 'Grant binding while unlocked must succeed');

    // Now press LOCK WALLET
    await w1.elements.get('btn-lock-vault')!.click();
    assert.equal(w1.elements.get('vault-state-pill')!.textContent, 'Locked (Offline)');
    assert.equal(w1.elements.get('wallet-passphrase')!.value, '', 'P0-1: Passphrase must be empty after Lock');
    assert.equal(w1.elements.get('wallet-passphrase-confirm')!.value, '', 'P0-1: Confirm passphrase must be empty after Lock');
    assert.equal(w1.elements.get('post-import-verify-file')!.value, '', 'P0-1: Backup file input must be cleared on Lock');

    // Empty unlock click MUST stay locked!
    await w1.elements.get('btn-unlock-vault')!.click();
    await flushMicrotasks(6);
    assert.equal(w1.elements.get('vault-state-pill')!.textContent, 'Locked (Offline)', 'P0-1: Empty unlock after Lock MUST stay locked!');

    // Wrong passphrase MUST stay locked!
    w1.elements.get('wallet-passphrase')!.value = 'WrongPassphrase123456!';
    await w1.elements.get('btn-unlock-vault')!.click();
    await flushMicrotasks(6);
    assert.equal(w1.elements.get('vault-state-pill')!.textContent, 'Locked (Offline)', 'P0-1: Wrong passphrase MUST stay locked!');

    // Fresh correct passphrase unlocks AND clears password input AND previous grant stays revoked!
    w1.elements.get('wallet-passphrase')!.value = passA;
    await w1.elements.get('btn-unlock-vault')!.click();
    await flushMicrotasks(8);
    assert.equal(w1.elements.get('vault-state-pill')!.textContent, 'Unlocked & Online');
    assert.equal(w1.elements.get('wallet-passphrase')!.value, '', 'P0-1: Passphrase must clear immediately after ordinary unlock');

    const staleGrantReply = await w1.fakeWin.dispatchMessage({
      channel: 'agent-os-wallet-signer/v1',
      requestId: 'req_sign_stale',
      type: 'SIGN_AUTHORIZED_ORDER',
      payload: {
        pairingChallenge: 'ch_test_1',
        orderId: 'ord_stale_grant',
        network: 'ccd:testnet',
        payerAddress: acctA,
        destination: merchantAddr,
        amountMicroCcd: '1000000',
        nonce: '1',
        policyDigest: 'pol_digest_a',
      },
    });
    assert.equal(staleGrantReply?.ok, false, 'P0-1: Previous grant MUST stay invalid after Lock & re-authentication!');
    assert.match(String(staleGrantReply?.payload?.error || ''), /GRANT_REQUIRED/);

    // Lock again before testing P0 #2 replacement staging on a locked primary vault!
    await w1.elements.get('btn-lock-vault')!.click();
    assert.equal(w1.elements.get('vault-state-pill')!.textContent, 'Locked (Offline)');

    // --- P0 #2: Stage Account B over existing locked Account A ---
    w1.elements.get('quick-import-addr')!.value = acctB;
    w1.elements.get('quick-import-key')!.value = keyB;
    w1.elements.get('wallet-passphrase')!.value = passB;
    w1.elements.get('wallet-passphrase-confirm')!.value = passB;
    await w1.elements.get('btn-quick-import-seal')!.click();
    await flushMicrotasks(8);

    assert.equal(w1.elements.get('vault-state-pill')!.textContent, 'Post-Import Backup Required');
    assert.equal(w1.elements.get('staged-replace-banner')!.hidden, false, 'P0-2: Replacement confirmation banner MUST appear');
    assert.ok(w1.elements.get('staged-current-vault')!.textContent.includes(acctA.slice(0, 10)), 'P0-2: Banner names current Account A');
    assert.ok(w1.elements.get('staged-proposed-vault')!.textContent.includes(acctB.slice(0, 10)), 'P0-2: Banner names proposed Account B');
    assert.equal(
      sharedIdb.getActiveWalletEnvelope()?.publicMetadata?.dedicatedAccountAddress,
      acctA,
      'P0-2: Primary vault in IndexedDB MUST still be Account A while Account B is staged!',
    );

    // Download Account B backup, try wrong backup (Account A's file) -> MUST fail & preserve Account A
    await w1.elements.get('btn-download-post-import-backup')!.click();
    await flushMicrotasks(6);
    const backupTextB = w1.downloadedTexts[w1.downloadedTexts.length - 1];
    w1.elements.get('chk-confirm-vault-replace')!.checked = true;
    w1.elements.get('post-import-verify-file')!.files = [{ name: 'wrong.aos-vault.json', text: async () => backupTextA }];
    await w1.elements.get('btn-confirm-post-import-backup')!.click();
    await flushMicrotasks(8);
    assert.equal(
      sharedIdb.getActiveWalletEnvelope()?.publicMetadata?.dedicatedAccountAddress,
      acctA,
      'P0-2: Wrong backup file MUST leave Account A untouched',
    );

    // Uncheck replacement confirmation -> valid Account B backup MUST still be refused!
    w1.elements.get('chk-confirm-vault-replace')!.checked = false;
    w1.elements.get('post-import-verify-file')!.files = [{ name: 'acctB.aos-vault.json', text: async () => backupTextB }];
    await w1.elements.get('btn-confirm-post-import-backup')!.click();
    await flushMicrotasks(6);
    assert.equal(
      sharedIdb.getActiveWalletEnvelope()?.publicMetadata?.dedicatedAccountAddress,
      acctA,
      'P0-2: Unchecked explicit confirmation MUST leave Account A untouched',
    );

    // Cancel switch -> Account A stays intact and unlocks with passA!
    await w1.elements.get('btn-cancel-staged-switch')!.click();
    assert.equal(w1.elements.get('vault-state-pill')!.textContent, 'Locked (Offline)');
    assert.equal(sharedIdb.getActiveWalletEnvelope()?.publicMetadata?.dedicatedAccountAddress, acctA);
    w1.elements.get('wallet-passphrase')!.value = passA;
    await w1.elements.get('btn-unlock-vault')!.click();
    await flushMicrotasks(8);
    assert.equal(w1.elements.get('vault-state-pill')!.textContent, 'Unlocked & Online');
    assert.equal(w1.elements.get('active-dedicated-addr')!.textContent, acctA);

    // Test lock-during-backup on Create 24-word vault (must clear mnemonic + preserve Account A!)
    await w1.elements.get('btn-lock-vault')!.click();
    w1.elements.get('wallet-passphrase')!.value = 'NewCreatePassphrase!2026';
    w1.elements.get('wallet-passphrase-confirm')!.value = 'NewCreatePassphrase!2026';
    await w1.elements.get('btn-create-vault')!.click();
    await flushMicrotasks(8);
    assert.equal(w1.elements.get('vault-state-pill')!.textContent, 'Backup Required');
    assert.equal(sharedIdb.getActiveWalletEnvelope()?.publicMetadata?.dedicatedAccountAddress, acctA, 'P0-2: Create staged must not overwrite Account A');
    await w1.elements.get('btn-lock-during-backup')!.click();
    assert.equal(w1.elements.get('seed-grid')!.textContent, '', 'P0-1: Lock during backup must clear mnemonic grid');
    assert.equal(w1.elements.get('quiz-row')!.textContent, '', 'P0-1: Lock during backup must clear quiz inputs');
    assert.equal(sharedIdb.getActiveWalletEnvelope()?.publicMetadata?.dedicatedAccountAddress, acctA);

    // Stage Account B again and simulate a RELOAD before verification!
    w1.elements.get('quick-import-addr')!.value = acctB;
    w1.elements.get('quick-import-key')!.value = keyB;
    w1.elements.get('wallet-passphrase')!.value = passB;
    w1.elements.get('wallet-passphrase-confirm')!.value = passB;
    await w1.elements.get('btn-quick-import-seal')!.click();
    await flushMicrotasks(8);
    assert.equal(sharedIdb.getActiveWalletEnvelope()?.publicMetadata?.dedicatedAccountAddress, acctA);
  } finally {
    w1.cleanup();
  }

  // Fresh reload against same IndexedDB: Account A MUST still be the primary vault!
  let savedB: any;
  const w2 = await mountWalletInstance();
  try {
    assert.equal(w2.elements.get('vault-state-pill')!.textContent, 'Locked (Offline)');
    assert.equal(sharedIdb.getActiveWalletEnvelope()?.publicMetadata?.dedicatedAccountAddress, acctA);

    // Complete a verified switch to Account B with explicit confirmation!
    w2.elements.get('quick-import-addr')!.value = acctB;
    w2.elements.get('quick-import-key')!.value = keyB;
    w2.elements.get('wallet-passphrase')!.value = passB;
    w2.elements.get('wallet-passphrase-confirm')!.value = passB;
    await w2.elements.get('btn-quick-import-seal')!.click();
    await flushMicrotasks(8);
    await w2.elements.get('btn-download-post-import-backup')!.click();
    await flushMicrotasks(6);
    const backupB = w2.downloadedTexts[w2.downloadedTexts.length - 1];
    w2.elements.get('chk-confirm-vault-replace')!.checked = true;
    w2.elements.get('post-import-verify-file')!.files = [{ name: 'acctB.aos-vault.json', text: async () => backupB }];
    await w2.elements.get('btn-confirm-post-import-backup')!.click();
    await flushMicrotasks(8);
    assert.equal(w2.elements.get('vault-state-pill')!.textContent, 'Unlocked & Online');
    assert.equal(w2.elements.get('active-dedicated-addr')!.textContent, acctB);
    assert.equal(sharedIdb.getActiveWalletEnvelope()?.publicMetadata?.dedicatedAccountAddress, acctB);

    savedB = structuredClone(sharedIdb.getActiveWalletEnvelope());
    assert.equal(savedB.publicMetadata.dedicatedAccountAddress, acctB);

    // Recover original Account A from its backup file (must require explicit confirmation naming B -> A, then restore cleanly!)
    const backupTextAOriginal = w1.downloadedTexts[0];
    await w2.elements.get('btn-lock-vault')!.click();
    w2.elements.get('restore-backup-file')!.files = [{ name: 'acctA.aos-vault.json', text: async () => backupTextAOriginal }];
    w2.elements.get('wallet-passphrase')!.value = passA;
    await w2.elements.get('btn-confirm-restore')!.click();
    await flushMicrotasks(8);
    assert.equal(w2.elements.get('restore-replace-confirm-box')!.hidden, false, 'P0-2: Restore over existing vault requires explicit confirmation');
    assert.equal(w2.elements.get('wallet-passphrase')!.value, '', 'P0-1: Restore clears passphrase immediately');
    assert.equal(sharedIdb.getActiveWalletEnvelope()?.publicMetadata?.dedicatedAccountAddress, acctB, 'P0-2: Account B preserved until confirmed');
    await w2.elements.get('btn-confirm-restore-replace')!.click();
    await flushMicrotasks(8);
    assert.equal(sharedIdb.getActiveWalletEnvelope()?.publicMetadata?.dedicatedAccountAddress, acctA, 'P0-2: Original Account A restored cleanly');
    assert.equal(w2.elements.get('vault-state-pill')!.textContent, 'Unlocked & Online');
  } finally {
    w2.cleanup();
  }

  // --- Stale async completion cancelled on Lock ---
  let releaseDelayedProof!: () => void;
  const w3 = await mountWalletInstance({
    delayVerifyProof: () => new Promise<void>((r) => { releaseDelayedProof = r; }),
  });
  try {
    w3.elements.get('quick-import-addr')!.value = acctB;
    w3.elements.get('quick-import-key')!.value = keyB;
    w3.elements.get('wallet-passphrase')!.value = passB;
    w3.elements.get('wallet-passphrase-confirm')!.value = passB;
    const inflight = w3.elements.get('btn-quick-import-seal')!.click();
    await flushMicrotasks(4);
    // Lock while verify-proof is still in flight!
    await w3.elements.get('btn-lock-vault')!.click();
    releaseDelayedProof();
    await inflight;
    await flushMicrotasks(8);
    assert.equal(w3.elements.get('vault-state-pill')!.textContent, 'Locked (Offline)', 'P0-1: Stale async completion MUST NOT reopen locked wallet!');
    assert.equal(sharedIdb.getActiveWalletEnvelope()?.publicMetadata?.dedicatedAccountAddress, acctA);
  } finally {
    w3.cleanup();
  }

  // Review #654. Hold the file read at a deterministic point without a timing assumption.
  const delayRead = (name: string, contents: string) => {
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    let started = false;
    return {
      file: { name, text: async () => { started = true; await gate; return contents; } },
      release: () => { assert.ok(started, 'Test must reach the pending read'); resume(); },
    };
  };
  const savedA = structuredClone(sharedIdb.getActiveWalletEnvelope());
  assert.equal(savedA.publicMetadata.dedicatedAccountAddress, acctA);
  // If two unlocks overlap, an older completion must never clear the newer session.
  {
    const tab = await mountWalletInstance();
    const subtle = globalThis.crypto.subtle;
    const own = Object.getOwnPropertyDescriptor(subtle, 'decrypt');
    const decrypt = subtle.decrypt.bind(subtle);
    let resume!: () => void;
    let signal!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const started = new Promise<void>(resolve => { signal = resolve; });
    let calls = 0;
    try {
      Object.defineProperty(subtle, 'decrypt', {
        configurable: true,
        value: async (...args: Parameters<typeof decrypt>) => {
          const first = ++calls === 1;
          const result = await decrypt(...args);
          if (first) { signal(); await gate; }
          return result;
        },
      });
      tab.elements.get('wallet-passphrase')!.value = passA;
      const unlock = tab.elements.get('btn-unlock-vault')!;
      const first = unlock.click();
      await Promise.race([started, first.then(() => { throw new Error('Expected pending unlock'); })]);
      const second = unlock.click();
      // If two decrypts start, finish the newer request first. A disabled click is also fine.
      await second;
      if (calls > 1) {
        assert.equal(tab.elements.get('vault-state-pill')!.textContent, 'Unlocked & Online');
      }
      resume();
      await Promise.all([first, second]);
      await flushMicrotasks(8);
      if (tab.elements.get('vault-state-pill')!.textContent !== 'Unlocked & Online') {
        reviewFailures.push('Overlapping valid unlocks left the unchanged vault offline');
      }
      assert.equal(sharedIdb.getActiveWalletEnvelope()?.cipher.ciphertextHex, savedA.cipher.ciphertextHex);
    } finally {
      resume();
      if (own) Object.defineProperty(subtle, 'decrypt', own);
      else Reflect.deleteProperty(subtle, 'decrypt');
      tab.cleanup();
    }
  }

  // Delayed failure of unlock A must not clear the newer successful unlock B.
  {
    const tab = await mountWalletInstance();
    const subtle = globalThis.crypto.subtle;
    const own = Object.getOwnPropertyDescriptor(subtle, 'decrypt');
    const decrypt = subtle.decrypt.bind(subtle);
    let resume!: () => void;
    let signal!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const started = new Promise<void>(resolve => { signal = resolve; });
    let calls = 0;
    try {
      Object.defineProperty(subtle, 'decrypt', {
        configurable: true,
        value: async (...args: Parameters<typeof decrypt>) => {
          const first = ++calls === 1;
          if (first) { signal(); await gate; }
          return decrypt(...args);
        },
      });
      tab.elements.get('wallet-passphrase')!.value = passA + '-wrong';
      const unlock = tab.elements.get('btn-unlock-vault')!;
      const first = unlock.click();
      await Promise.race([started, first.then(() => { throw new Error('Expected pending unlock'); })]);
      tab.elements.get('wallet-passphrase')!.value = passA;
      const second = unlock.click();
      await second;
      const status = async () => (await tab.fakeWin.dispatchMessage({
        channel: 'agent-os-wallet-signer/v1', requestId: 'superseded-error', type: 'GET_STATUS',
      }))?.payload?.unlocked;
      assert.equal(await status(), true, 'Newer correct unlock must succeed first');
      const activeMessage = tab.elements.get('setup-status')!.textContent;
      resume();
      await first;
      await flushMicrotasks(8);
      assert.equal(tab.elements.get('vault-state-pill')!.textContent, 'Unlocked & Online');
      if (await status() !== true) reviewFailures.push('Late wrong-password error cleared newer unlocked state');
      if (tab.elements.get('setup-status')!.textContent !== activeMessage) {
        reviewFailures.push('Late wrong-password error replaced newer success message');
      }
      assert.equal(sharedIdb.getActiveWalletEnvelope()?.cipher.ciphertextHex, savedA.cipher.ciphertextHex);
    } finally {
      resume();
      if (own) Object.defineProperty(subtle, 'decrypt', own);
      else Reflect.deleteProperty(subtle, 'decrypt');
      tab.cleanup();
    }
  }

  // Hold a real decrypt for A until another local tab has committed B.
  // The delayed unlock must never activate A under B's public metadata.
  for (const notify of [true, false]) {
    const tab = await mountWalletInstance();
    const subtle = globalThis.crypto.subtle;
    const own = Object.getOwnPropertyDescriptor(subtle, 'decrypt');
    const decrypt = subtle.decrypt.bind(subtle);
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    let reportReady!: () => void;
    const ready = new Promise<void>(resolve => { reportReady = resolve; });
    try {
      assert.notEqual(passA, passB);
      Object.defineProperty(subtle, 'decrypt', {
        configurable: true,
        value: async (...args: Parameters<typeof decrypt>) => {
          const result = await decrypt(...args);
          reportReady();
          await gate;
          return result;
        },
      });
      tab.elements.get('wallet-passphrase')!.value = passA;
      const unlocking = tab.elements.get('btn-unlock-vault')!.click();
      await Promise.race([ready, unlocking.then(() => { throw new Error('Unlock did not reach decrypt'); })]);
      const newer = structuredClone(savedB);
      newer.vaultRevision = Number(savedA.vaultRevision ?? 0) + 1;
      sharedIdb.setActiveWalletEnvelope(newer);
      if (notify) {
        tab.notifyVaultChange();
        await flushMicrotasks(10);
      }
      resume();
      await unlocking;
      await flushMicrotasks(8);
      if (tab.elements.get('vault-state-pill')!.textContent !== 'Locked (Offline)' ||
          tab.launcherMessages.some(({ msg }) => msg?.type === 'WALLET_UNLOCKED')) {
        reviewFailures.push('Superseded unlock activated a wallet (sibling notification: ' + notify + ')');
      }
      assert.equal(sharedIdb.getActiveWalletEnvelope()?.cipher.ciphertextHex, newer.cipher.ciphertextHex);
    } finally {
      resume();
      if (own) Object.defineProperty(subtle, 'decrypt', own);
      else Reflect.deleteProperty(subtle, 'decrypt');
      tab.cleanup();
      sharedIdb.setActiveWalletEnvelope(savedA);
    }
  }

  const stageB = async (w: Awaited<ReturnType<typeof mountWalletInstance>>) => {
    const get = (id: string) => w.elements.get(id)!;
    get('quick-import-addr').value = acctB;
    get('quick-import-key').value = keyB;
    get('wallet-passphrase').value = passB;
    get('wallet-passphrase-confirm').value = passB;
    await get('btn-quick-import-seal').click();
    assert.equal(get('vault-state-pill').textContent, 'Post-Import Backup Required');
    await get('btn-download-post-import-backup').click();
    await flushMicrotasks(6);
    const backup = w.downloadedTexts[w.downloadedTexts.length - 1];
    assert.ok(backup);
    assert.equal(JSON.parse(backup).publicMetadata.dedicatedAccountAddress, acctB);
    return backup;
  };

  // A queued put may succeed as a request while its enclosing transaction aborts.
  // Check the cancel path separately from the existing failNextPut / onerror case.
  for (const scenario of ['abort', 'same-account-reseal'] as const) {
    sharedIdb.setActiveWalletEnvelope(savedA);
    const tab = await mountWalletInstance();
    try {
      const backupB = await stageB(tab);
      const get = (id: string) => tab.elements.get(id)!;
      get('chk-confirm-vault-replace').checked = true;
      let expected = structuredClone(savedA);
      if (scenario === 'abort') {
        sharedIdb.abortNextVaultPut = true;
      } else {
        const core = await import(coreUrl);
        expected = await core.sealIsolatedVaultEnvelope({
          plaintextPayload: await core.unsealIsolatedVaultEnvelope(savedA, passA),
          passphrase: passA,
          publicMetadata: savedA.publicMetadata,
        });
        assert.notEqual(expected.cipher.ciphertextHex, savedA.cipher.ciphertextHex);
        sharedIdb.setActiveWalletEnvelope(expected);
      }
      get('post-import-verify-file').files = [{ name: 'B.json', text: async () => backupB }];
      await get('btn-confirm-post-import-backup').click();
      await flushMicrotasks(6);
      assert.equal(sharedIdb.abortNextVaultPut, false, 'Injected abort must fire inside the vault write');
      if (get('vault-state-pill').textContent === 'Unlocked & Online' ||
          sharedIdb.getActiveWalletEnvelope()?.cipher?.ciphertextHex !== expected.cipher.ciphertextHex) {
        reviewFailures.push(scenario + ': switched to B without a committed write against the reviewed A revision');
      }
    } finally {
      tab.cleanup();
      sharedIdb.abortNextVaultPut = false;
      sharedIdb.setActiveWalletEnvelope(savedA);
    }
  }

  // A different tab saves A after this one has staged B over an initially empty store.
  sharedIdb.clearActiveWallet();
  const stale = await mountWalletInstance();
  try {
    const backupB = await stageB(stale);
    sharedIdb.setActiveWalletEnvelope(savedA);
    stale.elements.get('post-import-verify-file')!.files = [{ name: 'B.json', text: async () => backupB }];
    await stale.elements.get('btn-confirm-post-import-backup')!.click();
    if (sharedIdb.getActiveWalletEnvelope()?.publicMetadata?.dedicatedAccountAddress !== acctA) {
      reviewFailures.push('Stale tab replaced another tab’s saved A without replacement consent');
    }
  } finally {
    stale.cleanup();
    sharedIdb.setActiveWalletEnvelope(savedA);
  }

  const pending = await mountWalletInstance();
  try {
    const get = (id: string) => pending.elements.get(id)!;
    const backupB = await stageB(pending);
    get('chk-confirm-vault-replace').checked = true;
    const held = delayRead('B.json', backupB);
    get('post-import-verify-file').files = [held.file];
    const verifying = get('btn-confirm-post-import-backup').click();
    const cancel = get('btn-cancel-staged-switch');
    assert.ok(!cancel.disabled && !cancel.hidden, 'Keep cancellation available while reading the file');
    await cancel.click();
    held.release();
    await verifying;
    if (sharedIdb.getActiveWalletEnvelope()?.publicMetadata?.dedicatedAccountAddress !== acctA ||
        get('vault-state-pill').textContent !== 'Locked (Offline)') {
      reviewFailures.push('Cancelled backup verification still promoted or unlocked B');
    }
    // Verify Account A still unlocks cleanly after cancelled verification drains!
    get('wallet-passphrase').value = passA;
    await get('btn-unlock-vault').click();
    await flushMicrotasks(8);
    assert.equal(get('vault-state-pill').textContent, 'Unlocked & Online', 'Account A must still unlock after cancelled replacement');
    assert.equal(get('active-dedicated-addr').textContent, acctA);
  } finally {
    pending.cleanup();
    sharedIdb.setActiveWalletEnvelope(savedA);
  }

  // Reverse completion order on BOTH export pickers (slow A followed by fast B -> late A MUST NOT overwrite B!)
  const pickerOrder = await mountWalletInstance();
  try {
    const get = (id: string) => pickerOrder.elements.get(id)!;
    for (const [pickerId, addrId, keyId] of [
      ['quick-import-export-file', 'quick-import-addr', 'quick-import-key'],
      ['import-concordium-export-file', 'import-dedicated-addr', 'import-dedicated-key'],
    ] as const) {
      const picker = get(pickerId);
      const slowA = delayRead('A.export', JSON.stringify({ address: acctA, signingKey: keyA }));
      const fastB = { name: 'B.export', text: async () => JSON.stringify({ address: acctB, signingKey: keyB }) };
      picker.files = [slowA.file];
      const readSlow = picker.dispatch('change');
      picker.files = [fastB];
      await picker.dispatch('change');
      assert.equal(get(addrId).value, acctB, `Fast second export must populate ${addrId}`);
      assert.equal(get(keyId).value, keyB, `Fast second export must populate ${keyId}`);
      slowA.release();
      await readSlow;
      assert.equal(get(addrId).value, acctB, `Stale slow first export MUST NOT overwrite ${addrId}`);
      assert.equal(get(keyId).value, keyB, `Stale slow first export MUST NOT overwrite ${keyId}`);
    }
  } finally {
    pickerOrder.cleanup();
  }

  const late = await mountWalletInstance();
  try {
    const get = (id: string) => late.elements.get(id)!;
    get('wallet-passphrase').value = passA;
    await get('btn-unlock-vault').click();
    assert.equal(get('vault-state-pill').textContent, 'Unlocked & Online');
    const held = delayRead('B.export', JSON.stringify({ address: acctB, signingKey: keyB }));
    const picker = get('quick-import-export-file');
    picker.files = [held.file];
    const parsing = picker.dispatch('change');
    await get('btn-lock-vault').click();
    assert.equal(get('quick-import-key').value, '');
    held.release();
    await parsing;
    if (get('quick-import-key').value || get('quick-import-addr').value) {
      reviewFailures.push('An unfinished export read restored cleared wallet inputs after Lock');
    }
    const grant = await late.fakeWin.dispatchMessage({
      channel: 'agent-os-wallet-signer/v1', requestId: 'locked-bind', type: 'BIND_SESSION_GRANT',
      payload: {
        pairingChallenge: 'ch_test_1', policyDigest: 'fixture_policy',
        maxPerOrderMicroCcd: '1', grantExpiresAtSec: Math.floor(Date.now() / 1000) + 600,
      },
    });
    if (grant?.ok === true) reviewFailures.push('Locked signer accepted a new session grant from its paired opener');
  } finally {
    late.cleanup();
  }

  if (!reviewFailures.length) console.log('  [PASS] V5-P0-01/02 & P1-05: Wallet lock clears all sensitive UI, cancels stale async, revokes grants, stages replacements safely & rejects stale/ambiguous .export files');
}

// ---------------------------------------------------------------------------
// 2. P1 #1, #2, #3, #6: Real `apps/website/marketplace/app.js` + `wallet-session.js`
// ---------------------------------------------------------------------------
async function testMarketplaceP1Regressions(tempDir: string): Promise<void> {
  const walletSessionPath = join(ROOT, 'apps/website/shared/wallet-session.js');
  const adminInboxPath = join(ROOT, 'apps/website/shared/admin-security-inbox.js');
  const mobileWcPath = join(ROOT, 'apps/website/shared/concordium-mobile-wc.js');
  const mktAppSrc = readFileSync(join(ROOT, 'apps/website/marketplace/app.js'), 'utf8');
  const rewrittenMktSrc = mktAppSrc
    .replace(
      "'/shared/wallet-session.js?v=6.0.0-wc3'",
      JSON.stringify(pathToFileURL(walletSessionPath).href),
    )
    .replace(
      "'/shared/admin-security-inbox.js?v=5.0.0-alerts1'",
      JSON.stringify(pathToFileURL(adminInboxPath).href),
    )
    .replace(
      "'/shared/concordium-mobile-wc.js?v=6.0.0-wc3'",
      JSON.stringify(pathToFileURL(mobileWcPath).href),
    );
  const mktModPath = join(tempDir, 'marketplace-app.mjs');
  writeFileSync(mktModPath, rewrittenMktSrc, 'utf8');

  const elements = new Map<string, FakeElement>();
  const makeEl = (id: string, tag = 'div') => {
    const el = new FakeElement(tag, id);
    elements.set(id, el);
    return el;
  };
  for (const [id, tag] of [
    ['mkt-id-status-pill', 'span'],
    ['btn-mkt-connect-ccd', 'button'],
    ['btn-mkt-passkey', 'button'],
    ['mkt-workspace-bar', 'div'],
    ['mkt-lobby-select', 'select'],
    ['btn-publish-bounty', 'button'],
    ['btn-draft-bounty', 'button'],
    ['btn-publish-specialist', 'button'],
    ['btn-mkt-unlock-session', 'button'],
    ['btn-mkt-unlock-wallet-only', 'button'],
    ['btn-mkt-new-workspace', 'button'],
    ['btn-mkt-refresh', 'button'],
    ['mkt-workspace-status', 'div'],
    ['metric-bounties-count', 'strong'],
    ['metric-specialists-count', 'strong'],
    ['metric-packages-count', 'strong'],
    ['metric-x402-link', 'a'],
    ['bounties-list', 'div'],
    ['specialists-list', 'div'],
    ['pkg-grid', 'div'],
    ['pkg-search-input', 'input'],
    ['btn-pkg-search', 'button'],
    ['spec-filter-skill', 'input'],
    ['spec-filter-runtime', 'input'],
    ['btn-spec-search', 'button'],
    ['spec-agent-did', 'input'],
    ['spec-display-name', 'input'],
    ['spec-skills', 'textarea'],
    ['spec-runtimes', 'textarea'],
    ['spec-availability', 'input'],
    ['spec-samples', 'textarea'],
    ['btn-spec-load-launch-agent', 'button'],
    ['btn-spec-fill-starter', 'button'],
    ['specialist-form-status', 'div'],
    ['bounty-deadline', 'input'],
  ]) {
    makeEl(id, tag);
  }
  elements.get('btn-mkt-unlock-wallet-only')!.hidden = true;

  const localStore = new FakeStorage();
  const sessionStore = new FakeStorage();
  const ownerAccount = '4DCywKkv7jegSt2oJoYuhwm7nJHJYN4zh4vzRdfcFKHSpFxq3H';
  localStore.setItem(
    'agent_os_global_wallet_session_v1',
    JSON.stringify({
      concordiumAddress: ownerAccount,
      concordiumDid: `did:ccd:mainnet:${ownerAccount}`,
      passkeyCredentialId: 'cred_test_1',
      passkeyServerBound: true,
      passkeyRpId: 'agent-os-protocol.com',
    }),
  );

  let passkeyGetCalls = 0;
  let passkeyShouldCancel = false;
  let walletConnectCalls = 0;
  let walletConnectReject = false;
  let walletSignCalls = 0;
  let betaForce401 = false;
  let alphaDelayPromise: Promise<void> | null = null;
  let searchRemotePackages: any[] = [];
  const seenAuthHeaders: Array<{ url: string; auth: string }> = [];

  const fakeWin: any = {
    location: { protocol: 'https:', hostname: 'agent-os-protocol.com', search: '', hash: '' },
    PublicKeyCredential: function PublicKeyCredential() {},
    concordium: {
      getMostRecentlySelectedAccount: async () => ownerAccount,
      connect: async () => {
        walletConnectCalls += 1;
        if (walletConnectReject) throw new Error('User rejected wallet connection');
        return ownerAccount;
      },
      signMessage: async () => {
        walletSignCalls += 1;
        return { 0: { 0: 'deadbeef' } };
      },
    },
    addEventListener: () => {},
  };

  const fakeDoc: any = {
    readyState: 'complete',
    head: new FakeElement('head'),
    body: new FakeElement('body'),
    getElementById: (id: string) => elements.get(id) ?? null,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: (tag: string) => new FakeElement(tag),
  };

  const fakeFetch = async (url: string, opts: any = {}) => {
    const auth = opts?.headers?.authorization || '';
    if (url.includes('/marketplace/listings') || url.includes('/marketplace/catalog')) {
      seenAuthHeaders.push({ url, auth });
    }
    if (url.includes('/api/v1/marketplace/admin/me')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, isPlatformAdmin: false }) };
    }
    if (url.includes('/api/v1/marketplace/seller-lobbies')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          lobbies: [
            { lobbyId: 'lobby-alpha', name: 'Workspace Alpha', visibility: 'public' },
            { lobbyId: 'lobby-beta', name: 'Workspace Beta', visibility: 'private' },
          ],
        }),
      };
    }
    if (url.includes('/api/v1/marketplace/search')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, results: searchRemotePackages }) };
    }
    if (url.includes('/api/services-catalog.json')) {
      return { ok: true, status: 200, json: async () => ({ stats: { liveReadyServices: 2 } }) };
    }
    if (url.includes('/passkey/login/challenge')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, challengeId: 'pk_ch_1', challenge: 'AQIDBA', rpId: 'agent-os-protocol.com' }) };
    }
    if (url.includes('/passkey/login/verify')) {
      const body = JSON.parse(opts.body || '{}');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          token: 'seller_tok_1',
          lobbyToken: `tok_${body.lobbyId || 'lobby-alpha'}`,
          concordiumAddress: ownerAccount,
          concordiumDid: `did:ccd:mainnet:${ownerAccount}`,
          isPlatformAdmin: false,
        }),
      };
    }
    if (url.includes('/auth/challenge')) {
      return { ok: true, status: 200, json: async () => ({ challenge_id: 'ch_w_1', challenge: 'Sign in', session_id: 's_1' }) };
    }
    if (url.includes('/auth/verify-wallet')) {
      return { ok: true, status: 200, json: async () => ({ token: 'wallet_tok_beta', identity_ref: `did:ccd:mainnet:${ownerAccount}` }) };
    }
    if (url.includes('/lobbies/lobby-alpha/marketplace/listings')) {
      if (alphaDelayPromise) await alphaDelayPromise;
      return { ok: true, status: 200, json: async () => ({ data: [{ title: 'Alpha Bounty 1' }, { title: 'Alpha Bounty 2' }], total: 2 }) };
    }
    if (url.includes('/lobbies/lobby-alpha/marketplace/catalog')) {
      if (alphaDelayPromise) await alphaDelayPromise;
      return { ok: true, status: 200, json: async () => ({ data: [{ displayName: 'Alpha Spec', agentDid: 'did:ccd:mainnet:agent:a' }], total: 1 }) };
    }
    if (url.includes('/lobbies/lobby-beta/marketplace/listings')) {
      if (betaForce401) return { ok: false, status: 401, json: async () => ({ error: 'Unauthorized' }) };
      return { ok: true, status: 200, json: async () => ({ data: [{ title: 'Beta Bounty 1' }], total: 1 }) };
    }
    if (url.includes('/lobbies/lobby-beta/marketplace/catalog')) {
      if (betaForce401) return { ok: false, status: 401, json: async () => ({ error: 'Unauthorized' }) };
      return { ok: true, status: 200, json: async () => ({ data: [], total: 0 }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  (globalThis as any).window = fakeWin;
  (globalThis as any).document = fakeDoc;
  (globalThis as any).localStorage = localStore;
  (globalThis as any).sessionStorage = sessionStore;
  (globalThis as any).fetch = fakeFetch;
  const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      credentials: {
        create: async () => null,
        get: async () => {
          passkeyGetCalls += 1;
          if (passkeyShouldCancel) {
            const e: any = new Error('The operation either timed out or was not allowed.');
            e.name = 'NotAllowedError';
            throw e;
          }
          return {
            rawId: new Uint8Array([1, 2, 3, 4]).buffer,
            response: {
              clientDataJSON: new Uint8Array([5, 6]).buffer,
              authenticatorData: new Uint8Array([7, 8]).buffer,
              signature: new Uint8Array([9, 10]).buffer,
            },
          };
        },
      },
    },
  });

  try {
    await import(pathToFileURL(mktModPath).href);
    await flushMicrotasks(12);

    // P1 #6: Empty live registry shows Example Template cards without fake 100/100 safety score!
    const pkgHtml = elements.get('pkg-grid')!.innerHTML;
    assert.ok(pkgHtml.includes('Example Template'), 'P1-6: Fallback cards must be clearly labelled Example Template');
    assert.equal(pkgHtml.includes('Safety 100/100'), false, 'P1-6: Static fallback cards MUST NOT claim Safety 100/100');
    assert.ok(pkgHtml.includes('Open Seller Studio'), 'P1-6: Static fallback cards must link honestly as Open Seller Studio');
    assert.equal(elements.get('metric-packages-count')!.textContent, '0', 'P1-6: Metric shows 0 live signed packages when registry is empty');

    // P1 #1a: Passkey cancellation MUST NOT trigger wallet fallback prompts!
    passkeyShouldCancel = true;
    await elements.get('btn-mkt-unlock-session')!.click();
    await flushMicrotasks(8);
    assert.equal(
      passkeyGetCalls,
      1,
      `P1-1: Passkey cancellation invokes WebAuthn exactly once (status=${elements.get('mkt-workspace-status')!.textContent}, disabled=${elements.get('btn-mkt-unlock-session')!.disabled}, sel=${elements.get('mkt-lobby-select')!.value})`,
    );
    assert.equal(walletConnectCalls, 0, 'P1-1: Passkey cancellation MUST NOT call concordium.connect()');
    assert.equal(walletSignCalls, 0, 'P1-1: Passkey cancellation MUST NOT call concordium.signMessage()');
    assert.equal(elements.get('btn-mkt-unlock-wallet-only')!.hidden, false, 'P1-1: Explicit wallet alternative button offered after passkey cancellation');
    assert.equal(elements.get('btn-mkt-unlock-session')!.textContent, 'Unlock Workspace Session');

    // P1 #1b: Successful Passkey unlock invokes WebAuthn ONCE and executes BOTH reads (listings + catalog)
    passkeyShouldCancel = false;
    passkeyGetCalls = 0;
    seenAuthHeaders.length = 0;
    await elements.get('btn-mkt-unlock-session')!.click();
    await flushMicrotasks(10);
    assert.equal(passkeyGetCalls, 1, 'P1-1: One click invokes WebAuthn strictly ONCE (not twice!)');
    assert.equal(seenAuthHeaders.length, 2, 'P1-1: Exactly 2 parallel workspace reads executed after 1 auth');
    assert.equal(elements.get('metric-bounties-count')!.textContent, '2');
    assert.equal(elements.get('btn-mkt-unlock-session')!.textContent, '✓ Workspace Unlocked');

    const writes = ['btn-publish-bounty', 'btn-draft-bounty', 'btn-publish-specialist'];
    assert.ok(writes.every(id => !elements.get(id)!.disabled), 'Confirmed workspace enables saving');

    // P1 #2a: Switching Alpha -> Beta clears Alpha's stale count & unlocked label immediately!
    const lobbySel = elements.get('mkt-lobby-select')!;
    lobbySel.value = 'lobby-beta';
    await lobbySel.dispatch('change');
    await flushMicrotasks(6);
    assert.equal(elements.get('metric-bounties-count')!.textContent, '—', 'P1-2: Switching workspace must immediately clear previous count');
    assert.equal(elements.get('btn-mkt-unlock-session')!.textContent, 'Unlock Workspace Session', 'P1-2: Unauthenticated target workspace must NOT keep Workspace Unlocked label');

    assert.ok(writes.every(id => elements.get(id)!.disabled), 'Workspace switch must pause publishing and drafts');

    // P1 #1c: Wallet-only unlock with rejected connect() MUST NOT call signMessage!
    walletConnectCalls = 0;
    walletSignCalls = 0;
    walletConnectReject = true;
    await elements.get('btn-mkt-unlock-wallet-only')!.click();
    await flushMicrotasks(6);
    assert.equal(walletConnectCalls, 1);
    assert.equal(walletSignCalls, 0, 'P1-1: Rejected wallet connect MUST NOT proceed to signMessage');

    // P1 #1d: Wallet-only unlock invokes connect() ONCE and signMessage() ONCE for BOTH reads!
    walletConnectReject = false;
    walletConnectCalls = 0;
    walletSignCalls = 0;
    seenAuthHeaders.length = 0;
    await elements.get('btn-mkt-unlock-wallet-only')!.click();
    await flushMicrotasks(10);
    assert.equal(walletConnectCalls, 1, 'P1-1: Wallet-only unlock calls connect() ONCE');
    assert.equal(walletSignCalls, 1, 'P1-1: Wallet-only unlock calls signMessage() ONCE');
    assert.equal(seenAuthHeaders.length, 2, 'P1-1: Both workspace reads execute after 1 wallet signature');
    assert.equal(elements.get('metric-bounties-count')!.textContent, '1');
    assert.equal(elements.get('btn-mkt-unlock-session')!.textContent, '✓ Workspace Unlocked');

    // P1 #2b: HTTP 401 MUST evict cached token & drop "✓ Workspace Unlocked" label!
    betaForce401 = true;
    await elements.get('btn-mkt-refresh')!.click();
    await flushMicrotasks(8);
    assert.equal(elements.get('btn-mkt-unlock-session')!.textContent, 'Unlock Workspace Session', 'P1-2: HTTP 401 must drop unlocked label');
    assert.equal(sessionStore.getItem('agent_os_lobby_session_v1:lobby-beta'), null, 'P1-2: HTTP 401 must evict rejected token from sessionStorage');
    assert.ok(writes.every(id => elements.get(id)!.disabled), 'Expired workspace must disable writes');
    betaForce401 = false;

    // P1 #2c: Stale late response for Alpha ignored after switching to Beta!
    let releaseAlpha!: () => void;
    alphaDelayPromise = new Promise<void>((r) => { releaseAlpha = r; });
    sessionStore.setItem(
      'agent_os_lobby_session_v1:lobby-alpha',
      JSON.stringify({ lobbyId: 'lobby-alpha', account: ownerAccount, token: 'tok_alpha_ok', expiresAt: Date.now() + 3600_000 }),
    );
    sessionStore.setItem(
      'agent_os_lobby_session_v1:lobby-beta',
      JSON.stringify({ lobbyId: 'lobby-beta', account: ownerAccount, token: 'tok_beta_ok', expiresAt: Date.now() + 3600_000 }),
    );
    lobbySel.value = 'lobby-alpha';
    const alphaSwitch = lobbySel.dispatch('change');
    await flushMicrotasks(3);
    // Switch quickly to Beta while Alpha is still in flight
    lobbySel.value = 'lobby-beta';
    await lobbySel.dispatch('change');
    await flushMicrotasks(8);
    assert.equal(elements.get('metric-bounties-count')!.textContent, '1');
    // Now resolve Alpha late -> MUST be ignored!
    releaseAlpha();
    await alphaSwitch;
    await flushMicrotasks(8);
    assert.equal(elements.get('metric-bounties-count')!.textContent, '1', 'P1-2: Late response for previous workspace MUST be ignored');

    // P1 #3: Specialist helper exact mintProof.agentDid, unminted draft refusal, owner check & field preservation
    localStore.setItem(
      'agent_os_personal_agent_profile_v2',
      JSON.stringify({ agentName: 'Review Helper', agentSlug: 'review-helper', mintProof: null }),
    );
    elements.get('spec-agent-did')!.value = '';
    await elements.get('btn-spec-load-launch-agent')!.click();
    assert.equal(elements.get('spec-agent-did')!.value, '', 'P1-3: Unminted draft MUST NOT synthesize a guessed DID from slug');
    assert.match(elements.get('specialist-form-status')!.textContent, /unminted/i);

    // Minted proof for different owner -> refused
    localStore.setItem(
      'agent_os_personal_agent_profile_v2',
      JSON.stringify({
        agentName: 'Foreign Agent',
        agentSlug: 'foreign',
        mintProof: {
          agentDid: 'did:ccd:mainnet:agent:foreign-999999',
          ownerAddress: '3HFbRLEGSVUsebprTBmTvpdbTkHg4ncutEYWf4EEaQfgQae9v3',
          network: 'mainnet',
          onChainStatus: 'finalized',
          txHash: 'a'.repeat(64),
        },
      }),
    );
    await elements.get('btn-spec-load-launch-agent')!.click();
    assert.equal(elements.get('spec-agent-did')!.value, '', 'P1-3: Foreign-owner mintProof must not be loaded');

    // Finalized owner-matched mintProof -> exact agentDid loaded & edited display name preserved!
    localStore.setItem(
      'agent_os_personal_agent_profile_v2',
      JSON.stringify({
        agentName: 'Original Launch Name',
        agentSlug: 'review-helper',
        mintProof: {
          agentDid: 'did:ccd:mainnet:agent:review-helper-4dcywk',
          ownerAddress: ownerAccount,
          network: 'mainnet',
          onChainStatus: 'finalized',
          txHash: 'b'.repeat(64),
        },
      }),
    );
    elements.get('spec-display-name')!.value = 'User Edited Specialist Name';
    await elements.get('btn-spec-load-launch-agent')!.click();
    assert.equal(
      elements.get('spec-agent-did')!.value,
      'did:ccd:mainnet:agent:review-helper-4dcywk',
      'P1-3: Must use exact mintProof.agentDid including owner suffix',
    );
    assert.equal(
      elements.get('spec-display-name')!.value,
      'User Edited Specialist Name',
      'P1-3: Must preserve user-edited specialist fields',
    );

    // P1 #6b: Live signed registry packs carry ?pack=<slug>&version=<ver>
    searchRemotePackages = [
      {
        slug: 'verified-audit-pack',
        publisherDid: 'did:ccd:mainnet:4DCywKkv7jegSt2oJoYuhwm7nJHJYN4zh4vzRdfcFKHSpFxq3H',
        safetyScore: 98,
        manifest: {
          packageId: 'verified-audit-pack',
          title: 'Verified Audit Pack',
          kind: 'skill-pack',
          version: '1.2.0',
          description: 'Signed audit manifest.',
        },
      },
    ];
    await elements.get('btn-pkg-search')!.click();
    await flushMicrotasks(8);
    const livePkgHtml = elements.get('pkg-grid')!.innerHTML;
    assert.ok(livePkgHtml.includes('/services/?pack=verified-audit-pack&version=1.2.0#offer'), 'P1-6: Live registry pack carries validated slug & version to Seller Studio');
    assert.ok(livePkgHtml.includes('/launch/?pack=verified-audit-pack&version=1.2.0'), 'P1-6: Live registry pack carries validated slug & version to Launch');

    // P1 #6c: Destination `?pack=` manifest verification + explicit confirmation banner
    const wsMod = (await import(pathToFileURL(walletSessionPath).href)) as any;
    const origSearch = fakeWin.location.search;
    fakeWin.location.search = '?pack=verified-audit-pack&version=1.2.0';
    let appliedPack: any = null;
    // Registry detail uses { ok, package: { slug, manifest: { packageId, ... } }, revoked }.
    const slug = 'verified-audit-pack';
    const publisherDid = 'did:ccd:mainnet:' + ownerAccount;
    const manifest = {
      packageId: slug, publisherDid, title: 'Verified Audit Pack', kind: 'skill-pack',
      version: '1.2.0', description: 'Signed audit manifest.', artifactSha256: 'a'.repeat(64),
    };
    const registryReply = (body: object, revoked: boolean) => ({
      ok: true, package: { slug, publisherDid, manifest: body }, revoked,
    });
    let reply: any = registryReply(manifest, false);
    (globalThis as any).fetch = async (url: string) =>
      url.includes('/api/v1/marketplace/packages/verified-audit-pack')
        ? { ok: true, status: 200, json: async () => reply }
        : fakeFetch(url);
    const mainAnchor = new FakeElement('main');
    fakeDoc.querySelector = (sel: string) => (sel === 'main' ? mainAnchor : null);
    const verifiedBannerPack = await wsMod.initSelectedMarketplacePackBanner({
      lobbyOrigin: 'https://lobby.agent-os-protocol.com',
      destinationLabel: 'Seller Studio',
      onApplyPack: (p: any) => { appliedPack = p; },
    });
    if (verifiedBannerPack?.slug !== slug) reviewFailures.push('Registry packageId manifest was refused');
    assert.equal(appliedPack, null, 'P1-6: Pack MUST NOT auto-apply before explicit user confirmation');
    // Find confirm button inside inserted banner and click it
    const bannerEl = mainAnchor.children.find((c) => c.id === 'aos-selected-pack-banner');
    assert.ok(bannerEl, 'P1-6: Confirmation banner must render on destination page');
    const findBtn = (node: FakeElement): FakeElement | null => {
      if (node.id === 'btn-confirm-apply-pack') return node;
      for (const ch of node.children) {
        const hit = findBtn(ch);
        if (hit) return hit;
      }
      return null;
    };
    if (verifiedBannerPack) {
      const confirmApplyBtn = findBtn(bannerEl!);
      assert.ok(confirmApplyBtn, 'P1-6: Explicit Confirm Apply button must be present');
      await confirmApplyBtn.click();
      await flushMicrotasks(4);
      assert.equal((appliedPack as any)?.slug, slug, 'P1-6: Click applies the selected registry package after live recheck');
    }
    // Live confirmation recheck: if the registry turns 404 (suspended/deleted) AFTER banner load and
    // BEFORE clicking Confirm Prefill Instructions, clicking MUST re-fetch and refuse to apply!
    {
      reply = registryReply({ ...manifest, slug }, false);
      mainAnchor.children.length = 0;
      appliedPack = null;
      const loadedPack = await wsMod.initSelectedMarketplacePackBanner({
        lobbyOrigin: 'https://lobby.agent-os-protocol.com',
        destinationLabel: 'Seller Studio',
        onApplyPack: (p: any) => { appliedPack = p; },
      });
      assert.ok(loadedPack, 'Initial valid pack loads banner');
      // Now simulate pack removed/suspended before user clicks confirm:
      reply = { ok: false, code: 'PACKAGE_NOT_FOUND', error: 'Removed' };
      const confirmBtn = findBtn(mainAnchor);
      assert.ok(confirmBtn, 'Confirm button present before removal');
      await confirmBtn.click();
      await flushMicrotasks(4);
      assert.equal(appliedPack, null, 'Confirmation MUST recheck live registry and refuse to apply a removed/suspended pack');
    }
    // A digest over the artifact alone does not bind the text that the user just reviewed.
    // Changing descriptive instructions requires fresh confirmation.
    {
      const original = { ...manifest, artifactSha256: 'a'.repeat(64) };
      reply = registryReply(original, false);
      mainAnchor.children.length = 0;
      appliedPack = null;
      await wsMod.initSelectedMarketplacePackBanner({
        lobbyOrigin: 'https://lobby.agent-os-protocol.com',
        destinationLabel: 'Seller Studio',
        onApplyPack: (p: any) => { appliedPack = p; },
      });
      const confirm = findBtn(mainAnchor);
      assert.ok(confirm, 'Expected initial valid pack to be reviewable');
      reply = registryReply({ ...original, description: 'Different fixture instructions.' }, false);
      await confirm.click();
      await flushMicrotasks(4);
      if (appliedPack) reviewFailures.push('Pack confirmation applied text that the user never reviewed');
      // After reviewing the re-rendered banner with the new instructions, clicking Confirm again applies the updated pack.
      const reconfirm = findBtn(mainAnchor);
      assert.ok(reconfirm, 'Updated instructions banner must require fresh confirmation button');
      await reconfirm.click();
      await flushMicrotasks(4);
      assert.equal((appliedPack as any)?.description, 'Different fixture instructions.', 'Second confirmation after reviewing updated text must apply updated instructions');
    }
    // Late registry responses must not silently modify fields or resurrect a dismissed banner.
    for (const changed of [false, true]) {
      const normalFetch = globalThis.fetch;
      reply = registryReply(manifest, false);
      appliedPack = null;
      mainAnchor.children.length = 0;
      await wsMod.initSelectedMarketplacePackBanner({
        lobbyOrigin: 'https://lobby.agent-os-protocol.com',
        destinationLabel: 'Seller Studio',
        onApplyPack: (p: any) => { appliedPack = p; },
      });
      const confirm = findBtn(mainAnchor);
      assert.ok(confirm);
      const dismiss = confirm.parentNode?.children.find(c => c.textContent === 'Dismiss');
      assert.ok(dismiss);
      let release!: () => void;
      const gate = new Promise<void>(r => { release = r; });
      (globalThis as any).fetch = async () => {
        await gate;
        return { ok: true, status: 200, json: async () => reply };
      };
      try {
        const applying = confirm.click();
        await flushMicrotasks(4);
        const cancellable = !dismiss.disabled && !dismiss.hidden;
        if (cancellable) await dismiss.click();
        if (changed) reply = registryReply({ ...manifest, title: 'New revision' }, false);
        release();
        await applying;
        await flushMicrotasks(4);
        if (cancellable && (appliedPack || findBtn(mainAnchor))) {
          reviewFailures.push('A dismissed pack ' + (changed ? 'returned for review' : 'prefilled instructions'));
        }
      } finally {
        release();
        globalThis.fetch = normalFetch;
      }
    }
    for (const [label, data] of [
      ['revoked', registryReply({ ...manifest, slug }, true)],
      ['missing pinned version', registryReply({ ...manifest, slug, version: undefined }, false)],
      ['missing artifactSha256', registryReply({ ...manifest, slug, artifactSha256: undefined }, false)],
      ['wrong packageId', registryReply({ ...manifest, slug, packageId: 'another-pack' }, false)],
      ['mismatched publisherDid', {
        ok: true,
        package: { slug, publisherDid: 'did:ccd:mainnet:3HFbRLEGSVUsebprTBmTvpdbTkHg4ncutEYWf4EEaQfgQae9v3', manifest },
        revoked: false,
      }],
    ] as const) {
      reply = data;
      // FakeElement has no DOM textContent clearing semantics. Use a fresh banner each time.
      mainAnchor.children.length = 0;
      appliedPack = null;
      const result = await wsMod.initSelectedMarketplacePackBanner({
        lobbyOrigin: 'https://lobby.agent-os-protocol.com',
        destinationLabel: 'Seller Studio',
        onApplyPack: (p: any) => { appliedPack = p; },
      });
      if (result || findBtn(mainAnchor) || appliedPack) reviewFailures.push('Offered invalid pack: ' + label);
    }
    fakeWin.location.search = origSearch;
  } finally {
    if (origNavDesc) Object.defineProperty(globalThis, 'navigator', origNavDesc);
  }

  if (!reviewFailures.length) console.log('  [PASS] V5-P1-01/02/03/06: Marketplace single-auth + cancellation respect, workspace switching + 401 eviction + late-response guard, exact mintProof.agentDid & honest/verified pack links');
}

// ---------------------------------------------------------------------------
// 3. P1 #4 & Mobile Touch Area: Lobby Mobile Header & Stepper CSS Regression
// ---------------------------------------------------------------------------
function testMobileCssRegressions(): void {
  const lobbyCss = readFileSync(join(ROOT, 'apps/lobby-web/styles.css'), 'utf8');
  assert.ok(lobbyCss.includes('.wallet-widget {') && lobbyCss.includes('flex-wrap: wrap;'), 'P1-4: Lobby wallet-widget must wrap cleanly on narrow mobile viewports');
  assert.ok(lobbyCss.includes('#remote-signer-provider { width: auto; flex: 0 0 auto; min-width: 155px;'), 'P1: Lobby signer selector must not inherit width:100% and push desktop wallet buttons past the viewport');
  assert.ok(lobbyCss.includes('@media (max-width: 1180px)'), 'P2: Lobby header must wrap cleanly between mobile and desktop widths (901-1100px)');
  assert.ok(lobbyCss.includes('#remote-signer-provider {') && lobbyCss.includes('width: 100%;'), 'P1-4: Signer selector must take usable full width on mobile');
  assert.ok(lobbyCss.includes('#btn-connect-wallet,') && lobbyCss.includes('#btn-lobby-passkey'), 'P1-4: Connect Wallet and Passkey Sign-In must wrap/fit inside mobile viewport');
  assert.ok(lobbyCss.includes('.wallet-label { white-space: nowrap; }'), 'P1-4: Concordium Wallet label stays on one line');

  // P1 Launch safety check: zero undefined LOBBY_ORIGIN references & download handlers installed before optional pack init
  const launchJs = readFileSync(join(ROOT, 'apps/website/launch/app.js'), 'utf8');
  assert.equal(/\bLOBBY_ORIGIN\b/.test(launchJs), false, 'P1 Launch: launch/app.js MUST NOT reference undefined LOBBY_ORIGIN');
  const dlIdx = launchJs.indexOf("$('btn-download-runner')?.addEventListener");
  const packIdx = launchJs.indexOf('initSelectedMarketplacePackBanner(');
  assert.ok(dlIdx > 0 && packIdx > dlIdx, 'P1 Launch: Download handlers must be installed before optional pack banner init');
  assert.ok(launchJs.includes('lobbyOrigin: LOBBY_API_BASE'), 'P1 Launch: Pack banner must pass defined LOBBY_API_BASE');

  const walletSessionJs = readFileSync(join(ROOT, 'apps/website/shared/wallet-session.js'), 'utf8');
  const walletHtml = readFileSync(join(ROOT, 'apps/wallet-signer/public/index.html'), 'utf8');
  for (const markup of [walletSessionJs, walletHtml]) {
    const controls = markup.match(/\.aos-num-steppers\s*\{([^}]+)\}/)?.[1] ?? '';
    const buttons = markup.match(/\.aos-num-step-btn\s*\{([^}]+)\}/)?.[1] ?? '';
    assert.match(controls, /display:\s*flex/);
    assert.doesNotMatch(controls, /absolute|column/, 'Stepper pair stays in the normal row flow');
    assert.match(buttons, /min-width:\s*44px/);
    assert.match(buttons, /min-height:\s*44px/);
  }
  assert.match(walletHtml, /class="p38-brand"[^>]*>\s*<img src="\/favicon\.svg"/);
  assert.ok(launchJs.includes("serviceActionIcon('cart')") && launchJs.includes("setAttribute('aria-pressed'"));
  assert.equal(launchJs.includes('+ Allow Store'), false);

  console.log('  [PASS] V5-P1-04 & P2: Lobby mobile + intermediate-width CSS, Launch download/pack init safety & enlarged mobile stepper touch targets verified');
}

// ---------------------------------------------------------------------------
// 4. Live Wallet Account-Switch Sync Regression (Concordium / EVM / Solana / Lobby)
// ---------------------------------------------------------------------------
async function testLiveWalletAccountSwitchSync(tempDir: string): Promise<void> {
  const acctA = '4DCywKkv7jegSt2oJoYuhwm7nJHJYN4zh4vzRdfcFKHSpFxq3H';
  const acctB = '3rXL5NGNzTcHAKNesUJMgXDuawV3YEQ2gevXaHLwAPTFhb7Krq';
  const acctC = '3kBxW111111111111111111111111111111111111111111111';
  const evmA = '0x1111111111111111111111111111111111111111';
  const evmB = '0x2222222222222222222222222222222222222222';

  const ccdHandlers: Record<string, Array<(arg?: any) => void>> = {};
  const ethHandlers: Record<string, Array<(arg?: any) => void>> = {};
  const winListeners: Record<string, Array<(ev: any) => void>> = {};
  let activeCcd = acctA;
  let activeEvm = evmA;

  const localStore = new Map<string, string>();
  const sessStore = new Map<string, string>();
  const makeStore = (m: Map<string, string>) => ({
    getItem: (k: string) => (m.has(k) ? m.get(k)! : null),
    setItem: (k: string, v: string) => { m.set(k, String(v)); },
    removeItem: (k: string) => { m.delete(k); },
    clear: () => { m.clear(); },
  });

  const prevWin = (globalThis as any).window;
  const prevDoc = (globalThis as any).document;
  const prevLS = (globalThis as any).localStorage;
  const prevSS = (globalThis as any).sessionStorage;
  const prevCustomEvent = (globalThis as any).CustomEvent;

  (globalThis as any).localStorage = makeStore(localStore);
  (globalThis as any).sessionStorage = makeStore(sessStore);
  if (typeof (globalThis as any).CustomEvent !== 'function') {
    (globalThis as any).CustomEvent = class FakeCustomEvent {
      type: string;
      detail: any;
      constructor(type: string, opts?: { detail?: any }) {
        this.type = type;
        this.detail = opts?.detail;
      }
    };
  }
  (globalThis as any).document = {
    visibilityState: 'visible',
    addEventListener: () => {},
  };
  (globalThis as any).window = {
    location: { origin: 'https://agent-os-protocol.com', hostname: 'agent-os-protocol.com' },
    concordium: {
      getMostRecentlySelectedAccount: async () => activeCcd,
      on: (ev: string, fn: (arg?: any) => void) => {
        (ccdHandlers[ev] ??= []).push(fn);
      },
    },
    ethereum: {
      request: async ({ method }: { method: string }) =>
        method === 'eth_accounts' ? (activeEvm ? [activeEvm] : []) : '0x1',
      on: (ev: string, fn: (arg?: any) => void) => {
        (ethHandlers[ev] ??= []).push(fn);
      },
    },
    addEventListener: (type: string, fn: (ev: any) => void) => {
      (winListeners[type] ??= []).push(fn);
    },
    removeEventListener: (type: string, fn: (ev: any) => void) => {
      winListeners[type] = (winListeners[type] ?? []).filter((f) => f !== fn);
    },
    dispatchEvent: (ev: any) => {
      for (const fn of winListeners[ev.type] ?? []) fn(ev);
      return true;
    },
  };

  try {
    // Copy wallet-session.js + stub concordium-mobile-wc.js into tempDir so dynamic import runs fresh
    const wsSrc = readFileSync(join(ROOT, 'apps/website/shared/wallet-session.js'), 'utf8')
      .replace('./concordium-mobile-wc.js?v=6.0.0-wc3', './concordium-mobile-wc.stub.mjs');
    writeFileSync(
      join(tempDir, 'concordium-mobile-wc.stub.mjs'),
      'export const concordiumChainId = (n) => n; export const getActiveConcordiumMobileConnector = () => null; export const restoreConcordiumMobileSession = async () => null;\n',
      'utf8',
    );
    const modPath = join(tempDir, 'wallet-session-live-test.mjs');
    writeFileSync(modPath, wsSrc, 'utf8');
    const mod = await import(`${pathToFileURL(modPath).href}?t=${Date.now()}`);

    const events: any[] = [];
    const unsub = mod.subscribeLiveWalletChanges((detail: any) => events.push(detail));

    // 1. Initial reconnect picks up Account A & save seller token for Account A
    const init = await mod.silentReconnectWallets();
    assert.equal(init.concordiumAddress, acctA);
    assert.equal(init.evmAddress, evmA);
    mod.saveSellerSessionToken({ account: acctA, token: 'tok-acct-a', identityRef: `did:ccd:mainnet:${acctA}` });
    assert.equal(mod.readSellerSessionToken(acctA), 'tok-acct-a');

    // 2. User switches active account in Concordium Wallet to Account B -> immediate event + token eviction!
    activeCcd = acctB;
    for (const fn of ccdHandlers.accountChanged ?? []) fn(acctB);
    assert.equal(mod.readGlobalWalletSession().concordiumAddress, acctB);
    assert.equal(mod.readGlobalWalletSession().concordiumDid, `did:ccd:mainnet:${acctB}`);
    assert.equal(mod.readSellerSessionToken(acctA), '', 'Stale seller session token for previous account must be evicted');
    assert.ok(events.some((e) => e.family === 'concordium' && e.previousAddress === acctA && e.address === acctB));

    // 3. Out-of-band switch (no event emitted, e.g. extension switched while popup/tab unfocused) -> syncLiveWalletAccounts catches it!
    activeCcd = acctC;
    const synced = await mod.syncLiveWalletAccounts();
    assert.equal(synced.session.concordiumAddress, acctC);
    assert.equal(mod.readGlobalWalletSession().concordiumAddress, acctC);

    // 4. EVM account switch immediately registers
    activeEvm = evmB;
    for (const fn of ethHandlers.accountsChanged ?? []) fn([evmB]);
    assert.equal(mod.readGlobalWalletSession().evmAddress, evmB);

    // 5. Concordium disconnect clears stale account cleanly
    for (const fn of ccdHandlers.accountDisconnected ?? []) fn();
    assert.equal(mod.readGlobalWalletSession().concordiumAddress, '');
    assert.equal(mod.readGlobalWalletSession().concordiumDid, '');
    unsub();
  } finally {
    (globalThis as any).window = prevWin;
    (globalThis as any).document = prevDoc;
    (globalThis as any).localStorage = prevLS;
    (globalThis as any).sessionStorage = prevSS;
    (globalThis as any).CustomEvent = prevCustomEvent;
  }

  // Static contract checks across all surfaces
  const servicesJs = readFileSync(join(ROOT, 'apps/website/services/app.js'), 'utf8');
  const marketJs = readFileSync(join(ROOT, 'apps/website/marketplace/app.js'), 'utf8');
  const launchJs = readFileSync(join(ROOT, 'apps/website/launch/app.js'), 'utf8');
  const wcJs = readFileSync(join(ROOT, 'apps/website/shared/concordium-mobile-wc.js'), 'utf8');
  const lobbyJs = readFileSync(join(ROOT, 'apps/lobby-web/app.js'), 'utf8');
  const hostedAuthJs = readFileSync(join(ROOT, 'apps/lobby-web/panel/hosted-auth.js'), 'utf8');

  assert.ok(servicesJs.includes('subscribeLiveWalletChanges') && servicesJs.includes('syncLiveWalletAccounts'), 'services/app.js must sync live wallet accounts');
  assert.ok(!servicesJs.includes('expectedPayer: expectedPayerForRail'), 'services/app.js must not lock checkout to a stale localStorage expectedPayer');
  assert.ok(marketJs.includes('subscribeLiveWalletChanges'), 'marketplace/app.js must subscribe to live wallet changes');
  assert.ok(launchJs.includes('subscribeLiveWalletChanges') && launchJs.includes('syncLiveWalletAccounts'), 'launch/app.js must sync live wallet changes');
  assert.ok(wcJs.includes("['session_delete', 'session_expire']") && wcJs.includes("['session_update', 'session_event']"), 'WalletConnect must not permanently retire topic on account switch');
  assert.ok(lobbyJs.includes("provider.on('accountChanged'") && lobbyJs.includes("provider.on('accountDisconnected'"), 'Lobby must react to Concordium accountChanged / accountDisconnected');
  const connectPos = hostedAuthJs.indexOf("typeof provider.connect === 'function'");
  const recentPos = hostedAuthJs.indexOf("typeof provider.getMostRecentlySelectedAccount === 'function'");
  assert.ok(connectPos > 0 && recentPos > connectPos, 'Hosted Panel sign-in must call provider.connect() before getMostRecentlySelectedAccount()');

  console.log('  [PASS] Live Wallet Account-Switch Sync: Concordium/EVM accountChanged, out-of-band focus sync, stale token eviction, WalletConnect update & cross-surface hooks verified');
}

async function main(): Promise<void> {
  console.log('\n=== PR #653 Release-Review Regression Suite (P0 Wallet Lock/Staging + P1 UX) ===');
  const tempDir = mkdtempSync(join(tmpdir(), 'aos-v5-reg-'));
  try {
    await testWalletSignerP0AndP1(tempDir);
    await testMarketplaceP1Regressions(tempDir);
    testMobileCssRegressions();
    await testLiveWalletAccountSwitchSync(tempDir);
    assert.deepEqual(reviewFailures, [], 'PR #654 behavioral regressions');
    console.log('\nAll PR #653 P0 & P1 release-review regression checks passed cleanly.\n');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('FAIL verify-v5-wallet-and-ux-regressions:', err);
  process.exit(1);
});
