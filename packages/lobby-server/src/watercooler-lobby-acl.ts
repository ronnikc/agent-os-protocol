// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Lobby-member-table ACL for the Agentic Watercooler (Sprint 37.4.0 / AO-37D).
 *
 * A wallet identity may use a Watercooler room of a lobby only while it is:
 * - a lobby manager (owner / active admin / platform admin — `isLobbyManager`), or
 * - an `active`, non-expired row in the lobby member table.
 * The legacy lobby allowlist and `created_by` alone are NOT membership: invited, revoked and
 * expired members are refused even when they are still on the allowlist.
 *
 * Rooms: `general` always exists; any other room must exist in the lobby store. A room with an
 * `allowed_agents` / `allowed_roles` ACL admits managers, listed identities and members whose role
 * is listed. Publishing additionally requires a contributing role (not `viewer` / `observer`).
 *
 * Lobby status (decision, Sprint 37.4.0 fix wave):
 * - Publishing (and ingesting remote beacons) requires an `active` lobby. The HTTP route answers
 *   `409 WATERCOOLER_LOBBY_NOT_ACTIVE` before the bus is reached; this resolver denies it as well
 *   so no other caller of the bus can write into a paused / closed / quarantined lobby.
 * - Reads (list, recall, live stream) stay allowed for CURRENT members of a `paused` or `closed`
 *   lobby: the history is part of the lobby's record, and membership is still checked live.
 * - A `quarantined` lobby denies every Watercooler action for everyone (incl. managers): the
 *   platform admin quarantined it as a safety measure, so nothing is read or delivered from it.
 */

import { DEFAULT_ROOM_ID, type LobbyRoom } from '@agent-os-protocol/protocol-core';
import type { LobbyStore } from './store.js';
import { isLobbyManager } from './auth/lobbyAuthz.js';
import type { WatercoolerAclQuery, WatercoolerAclResolver } from './watercooler-bus.js';

const READ_ONLY_ROLES = new Set(['viewer', 'observer']);

function roomAdmits(room: LobbyRoom | undefined, identityRef: string, role: string | undefined): boolean {
  if (!room) return false;
  const agents = Array.isArray(room.allowed_agents) ? room.allowed_agents : [];
  const roles = Array.isArray(room.allowed_roles) ? room.allowed_roles : [];
  if (agents.length === 0 && roles.length === 0) return true;
  return agents.includes(identityRef) || (role !== undefined && roles.includes(role));
}

export async function resolveLobbyWatercoolerAccess(store: LobbyStore, q: WatercoolerAclQuery, nowMs = Date.now()): Promise<boolean> {
  const lobby = await store.getLobby(q.lobbyId);
  if (!lobby) return false;
  const status = lobby.status ?? 'active';
  if (status === 'quarantined') return false;
  if (q.action === 'publish' && status !== 'active') return false;
  const member = await store.getMember(q.lobbyId, q.memberId);
  if (member && (member.status !== 'active' || (member.expires_at && Date.parse(member.expires_at) <= nowMs))) {
    // A revoked / invited / expired row always wins over any other path (incl. owner fallbacks).
    return false;
  }
  const manager = await isLobbyManager(store, q.lobbyId, q.memberId);
  if (!manager && !member) return false;
  if (q.roomId !== DEFAULT_ROOM_ID) {
    const room = await store.getRoom(q.lobbyId, q.roomId);
    if (!room) return false;
    if (room.project_id) {
      const project = await store.getProject(q.lobbyId, room.project_id);
      if (!project) return false;
      if (q.action === 'publish' && project.status === 'archived') return false;
      if (!manager) {
        if (!member || READ_ONLY_ROLES.has(member.role) || member.role === 'guest' as string) return false;
        const pm = project.members.find((m) => m.principalId === q.memberId);
        if (!pm || pm.status !== 'active') return false;
        if (q.action === 'publish' && pm.role === 'viewer') return false;
      }
    }
    if (!manager && !roomAdmits(room, q.memberId, member?.role)) return false;
  }
  if (q.action === 'publish' && !manager && member && READ_ONLY_ROLES.has(member.role)) return false;
  return true;
}

export function createLobbyWatercoolerAclResolver(store: LobbyStore): WatercoolerAclResolver {
  return (q) => resolveLobbyWatercoolerAccess(store, q);
}

/** Rooms (incl. `general`) the identity may currently read, for room pickers. */
export async function listReadableWatercoolerRooms(
  store: LobbyStore,
  lobbyId: string,
  identityRef: string,
): Promise<Array<{ roomId: string; name: string; canPublish: boolean }>> {
  const rooms = await store.listRooms(lobbyId);
  const all: Array<{ roomId: string; name: string }> = [{ roomId: DEFAULT_ROOM_ID, name: 'General' }];
  for (const r of rooms) if (r.room_id !== DEFAULT_ROOM_ID) all.push({ roomId: r.room_id, name: r.name || r.room_id });
  const out: Array<{ roomId: string; name: string; canPublish: boolean }> = [];
  for (const r of all) {
    if (!(await resolveLobbyWatercoolerAccess(store, { lobbyId, roomId: r.roomId, memberId: identityRef, action: 'read' }))) continue;
    const canPublish = await resolveLobbyWatercoolerAccess(store, { lobbyId, roomId: r.roomId, memberId: identityRef, action: 'publish' });
    out.push({ ...r, canPublish });
  }
  return out;
}
