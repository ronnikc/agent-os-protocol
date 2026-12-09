// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Bidirectional Inbound Chat Room Webhooks (Slack, Telegram, Discord).
 *
 * Complements `chatRelay.ts` (outbound lobby → chat channel) with cryptographically verified
 * inbound webhooks (chat channel → room-scoped lobby message):
 * - Constant-time signature / secret verification per provider
 * - Replay-window enforcement (5 min for Slack) & bounded event deduplication
 * - Explicit channel → LobbyRoom mapping via `LobbyRoom.external_bindings` (no unmapped leakage)
 * - Leading `@role` / `@agent` mention addressing
 * - Bot-echo suppression and pre-delivery `validateLobbyMessageContent()` secret/PII redaction
 */

import { createHmac, randomUUID, timingSafeEqual, verify as cryptoVerify, createPublicKey } from 'node:crypto';
import type { LobbyStore } from '../store.js';
import { getDecryptedSecret } from './githubApp.js';
import {
  DEFAULT_ROOM_ID,
  scanAndSanitizeUntrustedInput,
  validateLobbyMessageContent,
  type LobbyAgent,
  type LobbyMessage,
} from '@agent-os-protocol/protocol-core';

export type WebhookProvider = 'slack' | 'telegram' | 'discord';

export interface CheckpointChatCommand {
  decision: 'approve' | 'reject';
  runId: string;
  action: 'commit' | 'merge' | 'deploy' | 'scope-change';
  reason?: string;
}

export function parseCheckpointChatCommand(text: string): CheckpointChatCommand | null {
  const m = text.trim().match(/^\/(approve|reject)\s+([a-zA-Z0-9._-]+)\s+(commit|merge|deploy|scope-change)(?:\s+(.+))?$/i);
  if (!m) return null;
  return {
    decision: m[1].toLowerCase() as 'approve' | 'reject',
    runId: m[2],
    action: m[3].toLowerCase() as CheckpointChatCommand['action'],
    ...(m[4]?.trim() ? { reason: m[4].trim() } : {}),
  };
}

export interface InboundWebhookRequest {
  provider: WebhookProvider;
  lobbyId: string;
  rawBody: string;
  headers: Record<string, string | string[] | undefined>;
  nowSec?: number;
  /** Explicit allowlist of sender IDs authorized to execute `/approve` or `/reject` checkpoint commands (R7-04). */
  approverIds?: string[];
  /** Hook executed when an authorized approver sends a valid `/approve` or `/reject` command. */
  onCheckpointCommand?: (
    cmd: CheckpointChatCommand & { provider: WebhookProvider; senderId: string; senderName: string },
  ) => Promise<{ ok: boolean; message?: string }> | { ok: boolean; message?: string };
}

export interface InboundWebhookResult {
  status: number;
  body: Record<string, unknown>;
  /** Populated when an inbound chat message was validated and persisted to the lobby room. */
  message?: LobbyMessage;
  roomId?: string;
}

const SLACK_MAX_SKEW_SEC = 300;
const DEDUP_TTL_MS = 10 * 60 * 1000;
const DEDUP_MAX_ENTRIES = 2000;

const seenEvents = new Map<string, number>();

function isDuplicateEvent(key: string, nowMs = Date.now()): boolean {
  if (!key) return false;
  const existing = seenEvents.get(key);
  if (existing !== undefined && nowMs - existing < DEDUP_TTL_MS) return true;
  if (seenEvents.size >= DEDUP_MAX_ENTRIES) {
    for (const [k, ts] of seenEvents) {
      if (nowMs - ts >= DEDUP_TTL_MS || seenEvents.size >= DEDUP_MAX_ENTRIES) {
        seenEvents.delete(k);
      }
      if (seenEvents.size < DEDUP_MAX_ENTRIES * 0.8) break;
    }
  }
  seenEvents.set(key, nowMs);
  return false;
}

function headerValue(headers: Record<string, string | string[] | undefined>, name: string): string {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return Array.isArray(v) ? (v[0] ?? '') : (v ?? '');
    }
  }
  return '';
}

function constantTimeEquals(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length || ab.length === 0) return false;
  return timingSafeEqual(ab, bb);
}

/** Verify Slack's `X-Slack-Signature` (`v0=<hex>`) + `X-Slack-Request-Timestamp` (5-min window). */
export function verifySlackWebhookSignature(
  signingSecret: string,
  timestampHeader: string,
  signatureHeader: string,
  rawBody: string,
  nowSec = Math.floor(Date.now() / 1000),
): boolean {
  if (!signingSecret || !timestampHeader || !signatureHeader) return false;
  const ts = Number(timestampHeader);
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > SLACK_MAX_SKEW_SEC) return false;
  const base = `v0:${timestampHeader}:${rawBody}`;
  const expected = `v0=${createHmac('sha256', signingSecret).update(base).digest('hex')}`;
  return constantTimeEquals(expected, signatureHeader);
}

/** Verify Telegram's `X-Telegram-Bot-Api-Secret-Token` header in constant time. */
export function verifyTelegramWebhookSecret(expectedSecret: string, headerToken: string): boolean {
  if (!expectedSecret || !headerToken) return false;
  return constantTimeEquals(expectedSecret, headerToken);
}

/**
 * Verify Discord inbound webhook authentication:
 * - Supports standard Discord Ed25519 signature headers (`X-Signature-Ed25519` + `X-Signature-Timestamp`)
 *   when `secretOrPublicKey` is a 64-char hex Ed25519 public key, OR
 * - Shared webhook secret via `X-Agent-OS-Webhook-Secret` in constant time.
 */
export function verifyDiscordWebhookAuth(
  secretOrPublicKey: string,
  headers: Record<string, string | string[] | undefined>,
  rawBody: string,
): boolean {
  if (!secretOrPublicKey) return false;
  const shared = headerValue(headers, 'x-agent-os-webhook-secret');
  if (shared && constantTimeEquals(secretOrPublicKey, shared)) return true;

  const sigHex = headerValue(headers, 'x-signature-ed25519');
  const timestamp = headerValue(headers, 'x-signature-timestamp');
  if (!sigHex || !timestamp || !/^[0-9a-fA-F]{64}$/.test(secretOrPublicKey) || !/^[0-9a-fA-F]{128}$/.test(sigHex)) {
    return false;
  }
  try {
    // Wrap raw 32-byte Ed25519 public key in RFC 8410 SPKI DER header.
    const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
    const pubDer = Buffer.concat([spkiPrefix, Buffer.from(secretOrPublicKey, 'hex')]);
    const keyObj = createPublicKey({ key: pubDer, format: 'der', type: 'spki' });
    return cryptoVerify(null, Buffer.from(timestamp + rawBody, 'utf8'), keyObj, Buffer.from(sigHex, 'hex'));
  } catch {
    return false;
  }
}

/** Resolve which LobbyRoom an inbound external channel maps to (denies unmapped channels). */
export async function resolveInboundRoom(
  store: LobbyStore,
  lobbyId: string,
  provider: WebhookProvider,
  channelId: string,
  defaultExternalChannel?: string,
): Promise<string | null> {
  const rooms = await store.listRooms(lobbyId);
  for (const room of rooms) {
    if (room.external_bindings?.some((b) => b.provider === provider && b.channel_id === channelId)) {
      return room.room_id;
    }
  }
  if (defaultExternalChannel && channelId === defaultExternalChannel) {
    return DEFAULT_ROOM_ID;
  }
  if (!defaultExternalChannel && rooms.length <= 1) {
    return DEFAULT_ROOM_ID;
  }
  return null;
}

/** Parse leading `@slug` / `@role` / `@display_name` mentions to target a specific roster agent. */
export function parseMentionTarget(content: string, roster: LobbyAgent[]): string {
  const match = content.trim().match(/^@([a-zA-Z0-9._-]{2,64})\b/);
  if (!match) return 'all';
  const token = match[1].toLowerCase();
  const target = roster.find((a) =>
    a.status !== 'disconnected' && (
      a.agent_id.toLowerCase() === token ||
      (a.agent_role && a.agent_role.toLowerCase() === token) ||
      a.display_name.toLowerCase().replace(/\s+/g, '-') === token
    ),
  );
  return target ? target.agent_id : 'all';
}

interface ParsedExternalMessage {
  eventId: string;
  channelId: string;
  senderId: string;
  senderName?: string;
  text: string;
  isBot?: boolean;
}

function parseSlackPayload(payload: Record<string, unknown>): ParsedExternalMessage | null {
  const evt = (payload.event && typeof payload.event === 'object') ? payload.event as Record<string, unknown> : null;
  if (!evt || evt.type !== 'message') return null;
  const isBot = Boolean(evt.bot_id) || evt.subtype === 'bot_message';
  const text = typeof evt.text === 'string' ? evt.text : '';
  const channelId = typeof evt.channel === 'string' ? evt.channel : '';
  const senderId = typeof evt.user === 'string' ? evt.user : 'unknown';
  const eventId = String(payload.event_id ?? evt.client_msg_id ?? evt.ts ?? '');
  if (!channelId || !text.trim()) return null;
  return { eventId, channelId, senderId, text, isBot };
}

function parseTelegramPayload(payload: Record<string, unknown>): ParsedExternalMessage | null {
  const msg = (payload.message && typeof payload.message === 'object')
    ? payload.message as Record<string, unknown>
    : ((payload.edited_message && typeof payload.edited_message === 'object') ? payload.edited_message as Record<string, unknown> : null);
  if (!msg) return null;
  const chat = (msg.chat && typeof msg.chat === 'object') ? msg.chat as Record<string, unknown> : null;
  const from = (msg.from && typeof msg.from === 'object') ? msg.from as Record<string, unknown> : null;
  const text = typeof msg.text === 'string' ? msg.text : (typeof msg.caption === 'string' ? msg.caption : '');
  const channelId = chat?.id != null ? String(chat.id) : '';
  const senderId = from?.id != null ? String(from.id) : 'unknown';
  const senderName = typeof from?.username === 'string' ? from.username : (typeof from?.first_name === 'string' ? from.first_name : undefined);
  const isBot = Boolean(from?.is_bot);
  const eventId = String(payload.update_id ?? msg.message_id ?? '');
  if (!channelId || !text.trim()) return null;
  return { eventId, channelId, senderId, senderName, text, isBot };
}

function parseDiscordPayload(payload: Record<string, unknown>): ParsedExternalMessage | null {
  // Supports both Discord Interactions (type 2 command/option) and relayed Gateway message events.
  if (payload.type === 2 && payload.data && typeof payload.data === 'object') {
    const data = payload.data as { options?: Array<{ value?: unknown }>; name?: string };
    const optText = Array.isArray(data.options)
      ? data.options.map((o) => String(o.value ?? '')).filter(Boolean).join(' ')
      : '';
    const text = optText || (typeof data.name === 'string' ? `/${data.name}` : '');
    const channelId = typeof payload.channel_id === 'string' ? payload.channel_id : '';
    const member = (payload.member && typeof payload.member === 'object') ? payload.member as { user?: { id?: string; username?: string; bot?: boolean } } : null;
    const user = member?.user ?? (payload.user as { id?: string; username?: string; bot?: boolean } | undefined);
    if (!channelId || !text.trim()) return null;
    return {
      eventId: String(payload.id ?? ''),
      channelId,
      senderId: user?.id ?? 'unknown',
      senderName: user?.username,
      text,
      isBot: Boolean(user?.bot),
    };
  }
  const channelId = typeof payload.channel_id === 'string' ? payload.channel_id : '';
  const text = typeof payload.content === 'string' ? payload.content : '';
  const author = (payload.author && typeof payload.author === 'object') ? payload.author as { id?: string; username?: string; bot?: boolean } : null;
  if (!channelId || !text.trim()) return null;
  return {
    eventId: String(payload.id ?? ''),
    channelId,
    senderId: author?.id ?? 'unknown',
    senderName: author?.username,
    text,
    isBot: Boolean(author?.bot),
  };
}

/** Handle a signed inbound webhook from Slack, Telegram, or Discord into a room-scoped LobbyMessage. */
export async function handleInboundChatWebhook(
  store: LobbyStore,
  req: InboundWebhookRequest,
): Promise<InboundWebhookResult> {
  const { provider, lobbyId, rawBody, headers, nowSec } = req;
  const lobby = await store.getLobby(lobbyId);
  if (!lobby) return { status: 404, body: { error: 'Lobby not found' } };
  if (lobby.status !== 'active') return { status: 409, body: { error: 'Lobby is not active' } };

  const integ = await store.getIntegration(lobbyId, provider);
  if (!integ || integ.status !== 'active') {
    return { status: 404, body: { error: `${provider} integration is not active for this lobby` } };
  }

  const signingSecret = await getDecryptedSecret(lobbyId, provider, 'signing_secret', store).catch(() => null);
  if (!signingSecret) {
    return { status: 403, body: { error: `${provider} webhook signing secret is not configured` } };
  }

  // Verify provider signature / secret before trusting payload contents.
  if (provider === 'slack') {
    const ts = headerValue(headers, 'x-slack-request-timestamp');
    const sig = headerValue(headers, 'x-slack-signature');
    if (!verifySlackWebhookSignature(signingSecret, ts, sig, rawBody, nowSec)) {
      return { status: 401, body: { error: 'Invalid Slack webhook signature' } };
    }
  } else if (provider === 'telegram') {
    const token = headerValue(headers, 'x-telegram-bot-api-secret-token');
    if (!verifyTelegramWebhookSecret(signingSecret, token)) {
      return { status: 401, body: { error: 'Invalid Telegram webhook secret token' } };
    }
  } else if (provider === 'discord') {
    if (!verifyDiscordWebhookAuth(signingSecret, headers, rawBody)) {
      return { status: 401, body: { error: 'Invalid Discord webhook signature or secret' } };
    }
  }

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(rawBody || '{}') as Record<string, unknown>;
  } catch {
    return { status: 400, body: { error: 'Invalid JSON webhook body' } };
  }

  // Provider handshake challenges
  if (provider === 'slack' && payload.type === 'url_verification' && typeof payload.challenge === 'string') {
    return { status: 200, body: { challenge: payload.challenge } };
  }
  if (provider === 'discord' && payload.type === 1) {
    return { status: 200, body: { type: 1 } };
  }

  const parsed = provider === 'slack'
    ? parseSlackPayload(payload)
    : provider === 'telegram'
      ? parseTelegramPayload(payload)
      : parseDiscordPayload(payload);

  if (!parsed) {
    return { status: 200, body: { ok: true, ignored: true, reason: 'no_message_event' } };
  }
  if (parsed.isBot) {
    return { status: 200, body: { ok: true, ignored: true, reason: 'bot_message_ignored' } };
  }

  const dedupKey = parsed.eventId ? `${lobbyId}:${provider}:${parsed.eventId}` : '';
  if (dedupKey && isDuplicateEvent(dedupKey)) {
    return { status: 200, body: { ok: true, deduplicated: true } };
  }

  const roomId = await resolveInboundRoom(store, lobbyId, provider, parsed.channelId, integ.external_account_id);
  if (!roomId) {
    return { status: 403, body: { error: `Channel '${parsed.channelId}' is not bound to any room in this lobby` } };
  }

  const validated = validateLobbyMessageContent(parsed.text);
  if (!validated.ok) {
    return { status: 400, body: { error: validated.error } };
  }

  // Remote Durable Loop checkpoint command handling (Phase 7 Sprint 7.3.0 — fail-closed R7-04)
  const cpCmd = parseCheckpointChatCommand(validated.content);
  if (cpCmd) {
    const allowedApprovers = new Set((req.approverIds ?? []).map((id) => id.trim()).filter(Boolean));
    if (!allowedApprovers.has(parsed.senderId)) {
      return {
        status: 403,
        body: {
          error: `Sender "${parsed.senderId}" is not authorized to ${cpCmd.decision} loop checkpoints.`,
        },
      };
    }
    const outcome = req.onCheckpointCommand
      ? await req.onCheckpointCommand({
          ...cpCmd,
          provider,
          senderId: parsed.senderId,
          senderName: parsed.senderName || parsed.senderId,
        })
      : { ok: true, message: `${cpCmd.decision} recorded for ${cpCmd.runId}:${cpCmd.action}` };
    return {
      status: outcome.ok ? 200 : 400,
      body: {
        ok: outcome.ok,
        checkpoint_command: cpCmd,
        approved_by: `${provider}:${parsed.senderId}`,
        message: outcome.message,
      },
      roomId,
    };
  }

  // Defang inbound indirect prompt injections before persisting to lobby room
  const fw = scanAndSanitizeUntrustedInput(validated.content, {
    source: `${provider}:${parsed.channelId}`,
    mode: 'sanitize',
  });
  const safeContent = fw.sanitizedText;

  const roster = await store.roster(lobbyId);
  const toAgentId = parseMentionTarget(safeContent, roster);
  const seq = await store.nextSeq(lobbyId);
  const fromAgentId = `${provider}:${parsed.senderName || parsed.senderId}`;

  const message: LobbyMessage = {
    message_id: randomUUID(),
    seq,
    from_agent_id: fromAgentId,
    to_agent_id: toAgentId,
    message_type: 'chat',
    room_id: roomId,
    content: safeContent,
    created_at: new Date().toISOString(),
    delivered: false,
  };
  await store.appendMessage(lobbyId, message);

  return {
    status: 200,
    body: {
      ok: true,
      message_id: message.message_id,
      room_id: roomId,
      to_agent_id: toAgentId,
      redacted: validated.redacted,
    },
    message,
    roomId,
  };
}
