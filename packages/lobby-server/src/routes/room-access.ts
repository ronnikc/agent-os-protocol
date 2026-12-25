// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Shared Phase 44 room/thread access resolver for Hosted Lobby routes.
 * Enforces 6-role RBAC, revoked/invited immediate refusal, private visibility, and explicit
 * `allowed_agents` / `allowed_roles` ACL checks BEFORE creator fallbacks.
 */

import type { LobbyRoom } from '@agent-os-protocol/protocol-core';

export interface RoomAccessActor {
  role: 'visitor' | 'guest' | 'invited' | 'revoked' | 'expired' | 'member' | 'owner' | 'admin';
  /** Raw workspace LobbyMember.role (e.g. 'approver', 'security', 'contributor', 'operator', 'boss') when present. */
  memberRole?: string | null;
  identity: string | null;
  isManager: boolean;
  isMember: boolean;
}

/**
 * Authoritative room/thread access resolver shared across Adaptive Delivery Workflows (Phase 44)
 * and Swarm Blackboard routes (Phase 45).
 */
export function canActorAccessRoom(room: LobbyRoom | undefined, actor: RoomAccessActor): boolean {
  if (actor.role === 'revoked' || actor.role === 'invited' || actor.role === 'expired') return false;
  if (!room) return true;
  if (actor.isManager) return true;
  const isPrivateRoom = room.visibility !== 'public';
  if (isPrivateRoom && !actor.isMember) return false;
  // Enforce explicit allowed_agents / allowed_roles ACL BEFORE creator fallback!
  if (Array.isArray(room.allowed_agents) && room.allowed_agents.length > 0) {
    return Boolean(actor.identity && room.allowed_agents.includes(actor.identity));
  }
  if (Array.isArray(room.allowed_roles) && room.allowed_roles.length > 0) {
    const rawRole = typeof actor.memberRole === 'string' && actor.memberRole.trim() ? actor.memberRole.trim() : null;
    return room.allowed_roles.includes(actor.role) || Boolean(rawRole && room.allowed_roles.includes(rawRole));
  }
  if (room.created_by && actor.identity && room.created_by === actor.identity) return true;
  return !isPrivateRoom || actor.isMember;
}
