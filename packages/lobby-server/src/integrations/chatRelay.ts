// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { randomUUID } from 'node:crypto';
import type { LobbyStore } from '../store.js';
import { DEFAULT_ROOM_ID, redactSensitiveText, type LobbyMessage } from '@agent-os-protocol/protocol-core';
import { getDecryptedSecret } from './githubApp.js';

/**
 * Outbound chat relay — forwards a lobby message to the owner's connected Slack / Telegram / Discord
 * channel, so the swarm's activity shows up where the team already is. Owner-connected: it uses the
 * bot token the owner sealed per-lobby and the channel id they supplied on connect. This is the
 * OUTBOUND half (lobby → channel); the inbound half (channel → lobby) needs provider webhooks and is
 * a separate step. Entirely fire-and-forget: a failed post never blocks or fails lobby messaging.
 */

const CHAT_PROVIDERS = ['slack', 'telegram', 'discord'] as const;
type ChatProvider = (typeof CHAT_PROVIDERS)[number];

interface ProviderPostOutcome {
  ok: boolean;
  status?: number;
  error?: string;
}

/** POST one message to a single provider's channel with structured failure detail. */
async function postToProvider(
  provider: ChatProvider,
  token: string,
  channelId: string,
  text: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ProviderPostOutcome> {
  try {
    if (provider === 'telegram') {
      const res = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: channelId, text, disable_web_page_preview: true }),
      });
      if (res.ok) return { ok: true, status: res.status };
      const body = await res.text().catch(() => '');
      return { ok: false, status: res.status, error: body.slice(0, 200) || `HTTP ${res.status}` };
    }
    if (provider === 'slack') {
      const res = await fetchImpl('https://slack.com/api/chat.postMessage', {
        method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8', authorization: `Bearer ${token}` },
        body: JSON.stringify({ channel: channelId, text }),
      });
      // Slack returns 200 with { ok: false, error } on failures — treat those as not-delivered.
      const body = await res.json().catch(() => ({} as Record<string, unknown>)) as { ok?: boolean; error?: string };
      if (res.ok && body?.ok !== false) return { ok: true, status: res.status };
      return { ok: false, status: res.status, error: body?.error || `HTTP ${res.status}` };
    }
    if (provider === 'discord') {
      const res = await fetchImpl(`https://discord.com/api/v10/channels/${channelId}/messages`, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bot ${token}` },
        body: JSON.stringify({ content: text }),
      });
      if (res.ok) return { ok: true, status: res.status };
      const body = await res.text().catch(() => '');
      return { ok: false, status: res.status, error: body.slice(0, 200) || `HTTP ${res.status}` };
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  return { ok: false, error: `unsupported provider: ${provider}` };
}

/** Build the relayed line: "Name: content", redacted and trimmed to a safe length for chat APIs. */
export function formatRelayText(fromName: string, content: string): string {
  const name = (fromName || 'agent').trim();
  const body = redactSensitiveText((content || '').trim()).text;
  return `${name}: ${body}`.slice(0, 3500);
}

/**
 * Relay a lobby message to every connected chat provider that has an active integration AND a target
 * channel id. Resolves the sender's display name from the roster. Best-effort and non-throwing.
 * Returns the providers actually posted to (useful for tests / observability).
 */
export async function relayLobbyMessageToChatApps(
  store: LobbyStore,
  lobbyId: string,
  message: Pick<LobbyMessage, 'from_agent_id' | 'content' | 'message_type' | 'room_id'>,
  opts: { fetchImpl?: typeof fetch } = {},
): Promise<ChatProvider[]> {
  const delivered: ChatProvider[] = [];
  try {
    if (!message?.content) return delivered;
    const roomId = message.room_id || DEFAULT_ROOM_ID;
    const room = await store.getRoom(lobbyId, roomId).catch(() => undefined);
    const roomBindings = room?.external_bindings ?? [];
    // Non-default rooms only relay to explicitly bound channels — never leak private room chatter to global channel.
    if (roomId !== DEFAULT_ROOM_ID && roomBindings.length === 0) return delivered;

    // Resolve a human name for the sender; 'system' relays as "Agent OS", the owner as "Owner".
    let fromName = message.from_agent_id || 'agent';
    if (fromName === 'system') fromName = 'Agent OS';
    else if (fromName === 'LobbyOwner') fromName = 'Owner';
    else {
      const agent = await store.getAgent(lobbyId, message.from_agent_id).catch(() => null);
      if (agent?.display_name) fromName = agent.display_name;
    }
    const text = formatRelayText(fromName, message.content);

    for (const provider of CHAT_PROVIDERS) {
      const integ = await store.getIntegration(lobbyId, provider).catch(() => undefined);
      if (!integ || integ.status !== 'active') continue;
      const roomChannels = roomBindings.filter((b) => b.provider === provider).map((b) => b.channel_id);
      const targetChannels = roomChannels.length > 0
        ? roomChannels
        : (roomId === DEFAULT_ROOM_ID && integ.external_account_id ? [integ.external_account_id] : []);
      if (targetChannels.length === 0) continue;
      const token = await getDecryptedSecret(lobbyId, provider, 'bot_token', store).catch(() => null);
      if (!token) continue;
      for (const channelId of targetChannels) {
        const outcome = await postToProvider(provider, token, channelId, text, opts.fetchImpl ?? fetch);
        if (outcome.ok) {
          if (!delivered.includes(provider)) delivered.push(provider);
        } else {
          const reason = redactSensitiveText(outcome.error ?? 'delivery failed').text;
          console.warn(`[chat-relay] ${provider} post failed for lobby ${lobbyId} (room=${roomId}): ${reason}`);
          const seq = await store.nextSeq(lobbyId).catch(() => 0);
          await store.appendEvent({
            event_id: randomUUID(),
            lobby_id: lobbyId,
            seq,
            type: 'chat_relay_failed',
            actor_id: 'system',
            at: new Date().toISOString(),
            detail: { provider, room_id: roomId, channel_id: channelId, status: outcome.status, error: reason },
          }).catch(() => {});
        }
      }
    }
  } catch (e) {
    console.warn('[chat-relay] relay error:', (e as Error)?.message ?? e);
  }
  return delivered;
}
