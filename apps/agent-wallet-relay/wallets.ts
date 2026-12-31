// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital
//
// The side of the relay that wallets connect to. A wallet opens the connection and proves that it holds its relay key.
// Requests of the agent go to the wallet and the answer goes back. Nothing of that is stored or logged.

import { createPublicKey, randomBytes, verify } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import type { PairingDesk } from './oauth.js';
import { Limiter, type RelayStore } from './store.js';

const HELLO_MS = 10_000;
/** A wallet connects to enter a code. It then has time to set the limits. */
const CODE_MS = 20_000;
const PAIRING_MS = 16 * 60_000;
const SILENCE_MS = 60_000;
const ANSWER_MS = 25_000;
const MAX_MESSAGE = 65_536;
const MAX_PER_ADDRESS = 40;
/** The part of all connections that wallets without a pairing may use. The others can always come back. */
const UNPAIRED_SHARE = 0.25;
const MAX_UNPAIRED_PER_ADDRESS = 5;

export type Answer = { result?: unknown; error?: string };
interface Wallet { paired: boolean; socket: WebSocket; key: string; address: string; heard: number; waiting: Map<number, (answer: Answer) => void> }

export function isWalletProof(key: unknown, signature: unknown, origin: string, nonce: string): key is string {
  if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key) || typeof signature !== 'string' || !/^[a-f0-9]{128}$/.test(signature)) return false;
  try {
    const publicKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(key, 'hex').toString('base64url') }, format: 'jwk' });
    return verify(null, Buffer.from(`concordium-agent-wallet-relay:1:${origin}:${nonce}`), publicKey, Buffer.from(signature, 'hex'));
  } catch {
    return false;
  }
}

export class WalletHub {
  private readonly server = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE, perMessageDeflate: false });
  private readonly wallets = new Map<string, Wallet>();
  private readonly open = new Map<string, number>();
  private readonly messages: Limiter;
  private count = 0;

  constructor(private readonly origin: string, private readonly store: RelayStore, private readonly desk: PairingDesk, private readonly now: () => number,
    private readonly max: number) {
    this.messages = new Limiter(120, 10_000, now);
  }

  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, address: string): void {
    const held = this.open.get(address) ?? 0;
    // Wallets are browser extensions. A web page has no business here.
    const isPage = /^https?:/i.test(req.headers.origin ?? '');
    if (isPage || held >= MAX_PER_ADDRESS || this.server.clients.size >= this.max) {
      socket.end(`HTTP/1.1 ${isPage ? '403 Forbidden' : '503 Service Unavailable'}\r\nConnection: close\r\n\r\n`);
      return;
    }
    this.server.handleUpgrade(req, socket, head, (ws) => {
      this.open.set(address, (this.open.get(address) ?? 0) + 1);
      ws.once('close', () => {
        const left = (this.open.get(address) ?? 1) - 1;
        if (left > 0) this.open.set(address, left);
        else this.open.delete(address);
      });
      this.greet(ws, address);
    });
  }

  private greet(socket: WebSocket, address: string): void {
    const nonce = randomBytes(32).toString('hex');
    const say = (message: object) => { if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message)); };
    let wallet: Wallet | undefined;
    let limit = setTimeout(() => socket.terminate(), HELLO_MS);
    socket.on('error', () => socket.terminate());
    socket.on('close', () => {
      clearTimeout(limit);
      if (!wallet) return;
      for (const done of [...wallet.waiting.values()]) done({ error: 'wallet_offline' });
      if (this.wallets.get(wallet.key) === wallet) {
        this.wallets.delete(wallet.key);
        this.desk.left(wallet.key);
      }
    });
    const listen = (data: unknown, isBinary: boolean) => {
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(String(data));
        if (isBinary || !message || typeof message !== 'object') throw new Error();
      } catch {
        socket.terminate();
        return;
      }
      if (!wallet) {
        clearTimeout(limit);
        const { key } = message;
        if (message.type !== 'hello' || !isWalletProof(key, message.signature, this.origin, nonce)) {
          socket.terminate();
          return;
        }
        const connection = this.store.byWallet(key);
        if (message.known === true && !connection) {
          say({ type: 'gone' });
          socket.close();
          return;
        }
        if (connection) this.store.touch(connection);
        else {
          const others = [...this.wallets.values()].filter((w) => !w.paired);
          if (others.length >= Math.max(1, this.max * UNPAIRED_SHARE) || others.filter((w) => w.address === address).length >= MAX_UNPAIRED_PER_ADDRESS) {
            socket.close();
            return;
          }
          limit = setTimeout(() => socket.close(), CODE_MS);
        }
        const earlier = this.wallets.get(key);
        wallet = { paired: Boolean(connection), socket, key, address, heard: this.now(), waiting: new Map() };
        this.wallets.set(key, wallet);
        // The same wallet came back before the old connection was noticed to be dead.
        earlier?.socket.terminate();
        say({ type: 'ready' });
        return;
      }
      wallet.heard = this.now();
      if (!this.messages.hit(wallet.key)) {
        socket.terminate();
        return;
      }
      if (message.type === 'ping') say({ type: 'pong' });
      else if (message.type === 'answer') {
        const { result, error } = message;
        wallet.waiting.get(Number(message.id))?.(
          result !== undefined ? { result } : { error: typeof error === 'string' && /^[a-z_]{1,48}$/.test(error) ? error : 'wallet_error' });
      } else {
        const reply = this.handle(wallet, message);
        if (!reply.error && message.type === 'pair') {
          clearTimeout(limit);
          limit = setTimeout(() => socket.close(), PAIRING_MS);
        }
        if (!reply.error && message.type === 'approve') {
          clearTimeout(limit);
          wallet.paired = true;
        }
        say({ type: 'reply', id: Number(message.id) || 0, ...reply });
      }
    };
    socket.on('message', (data, isBinary) => {
      try {
        listen(data, isBinary);
      } catch (error) {
        // A fault with one wallet must not end the connections of the others.
        console.error(`[agent-wallet-relay] ${(error as Error).name}`);
        socket.terminate();
      }
    });
    say({ type: 'challenge', nonce });
  }

  private handle({ key, address }: Wallet, message: Record<string, unknown>): Record<string, unknown> {
    const expires = message.expires === 0 || (Number.isSafeInteger(message.expires) && Number(message.expires) > this.now()) ? Number(message.expires) : undefined;
    const connection = this.store.byWallet(key);
    switch (message.type) {
      case 'pair':
        return connection ? { error: 'already_paired' } : this.desk.claim(key, address, message.code);
      case 'approve':
        return expires === undefined ? { error: 'invalid_input' } : this.desk.approve(key, expires);
      case 'deny':
        this.desk.left(key);
        return {};
      case 'renew':
        if (expires === undefined || !connection) return { error: 'invalid_input' };
        this.store.setExpiry(connection.id, expires);
        return {};
      case 'disconnect':
        if (connection) this.store.remove(connection.id);
        return {};
      default:
        return { error: 'unknown_method' };
    }
  }

  /** Pass one request on. The wallet decides what happens. */
  call(key: string, op: string, args: unknown): Promise<Answer> {
    const wallet = this.wallets.get(key);
    if (!wallet) return Promise.resolve({ error: 'wallet_offline' });
    this.count += 1;
    const id = this.count;
    return new Promise((resolve) => {
      const timer = setTimeout(() => wallet.waiting.get(id)?.({ error: 'wallet_timeout' }), ANSWER_MS);
      wallet.waiting.set(id, (answer) => {
        clearTimeout(timer);
        wallet.waiting.delete(id);
        resolve(answer);
      });
      wallet.socket.send(JSON.stringify({ type: 'call', id, op, args }));
    });
  }

  /** The connection ended on this side, for example at the date that the owner chose. */
  dismiss(key: string): void {
    const wallet = this.wallets.get(key);
    if (!wallet) return;
    wallet.socket.send(JSON.stringify({ type: 'gone' }));
    wallet.socket.close();
  }

  sweep(): void {
    this.messages.sweep();
    for (const { socket, heard } of this.wallets.values()) if (this.now() - heard > SILENCE_MS) socket.terminate();
  }

  close(): void {
    for (const socket of this.server.clients) socket.terminate();
    this.server.close();
  }
}
