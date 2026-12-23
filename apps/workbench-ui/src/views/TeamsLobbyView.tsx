// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 40 Native Teams & Lobbies View (porting classic agent-os-panel/tabs/lobby.js & messages.js).
 *
 * Gives local desktop users full native Lobby capabilities with zero legacy tabs:
 * - View active Local Lobby or connected Remote Swarm Lobby (mode, ID, URL, connected roster)
 * - Connect to any Remote Lobby URL (e.g. https://lobby.agent-os-protocol.com or self-hosted) at runtime
 * - Disconnect back to Local Only mode at any time
 * - Create a Lobby (remote or local room), copy shareable Invite Links, and invite participants/DIDs
 * - Create/switch Rooms (#general + custom rooms) and send live Lobby messages
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Globe,
  Hash,
  Home,
  Link2,
  MessageSquare,
  Paperclip,
  Plus,
  RefreshCw,
  Send,
  Unplug,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import { extractErrorMessage, fetchJson } from '../api';
import {
  buildMessageScopeKey,
  reconcileScopedAttachment,
  readRoomFile,
} from '../workbench-state';

interface ModeInfo {
  mode: 'local' | 'swarm';
  lobbyUrl: string;
  lobby_id: string;
  lobby_name?: string;
  lobby_connected?: boolean;
  localLobbyAgents?: number;
  localLobbyBoss?: string | null;
}

interface LobbyRoomItem {
  room_id: string;
  name?: string;
  description?: string;
  allowed_roles?: string[];
  allowed_agents?: string[];
}

interface RemoteLobbyItem {
  lobby_id: string;
  name?: string;
  visibility?: string;
  join_policy?: string;
  agent_count?: number;
}

interface LobbyMessageItem {
  local_file?: { name: string; sizeBytes: number };
  message_id?: string;
  from_agent_id?: string;
  from_display_name?: string;
  from?: string;
  to_agent_id?: string;
  to_display_name?: string;
  room_id?: string;
  content?: string;
  text?: string;
  message_type?: string;
  created_at?: string;
  ts?: string;
}

interface RosterAgentItem {
  agent_id?: string;
  slug?: string;
  display_name?: string;
  name?: string;
  agent_role?: string;
  role?: string;
  status?: string;
  identity_ref?: string;
}

export interface TeamsLobbyViewProps {
  initialSection?: 'lobbies' | 'messages';
  onLobbyChanged?: () => void;
  onStatus?: (msg: string) => void;
}

const HOSTED_LOBBY_PRESET = 'https://lobby.agent-os-protocol.com';

export function TeamsLobbyView({ initialSection = 'lobbies', onLobbyChanged, onStatus }: TeamsLobbyViewProps) {
  const [modeInfo, setModeInfo] = useState<ModeInfo | null>(null);
  const [rooms, setRooms] = useState<LobbyRoomItem[]>([]);
  const [activeRoomId, setActiveRoomId] = useState('general');
  const [messages, setMessages] = useState<LobbyMessageItem[]>([]);
  const [roster, setRoster] = useState<RosterAgentItem[]>([]);
  const [remoteLobbies, setRemoteLobbies] = useState<RemoteLobbyItem[]>([]);
  const [members, setMembers] = useState<Array<{ id?: string; identity_ref: string; role: string; status: string }>>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Connect to Remote Lobby state
  const [remoteUrlInput, setRemoteUrlInput] = useState(HOSTED_LOBBY_PRESET);
  const [remoteLobbyIdInput, setRemoteLobbyIdInput] = useState('');

  // Create Lobby state
  const [newLobbyName, setNewLobbyName] = useState('');
  const [newLobbyVisibility, setNewLobbyVisibility] = useState<'public' | 'private'>('private');
  const [newLobbyPolicy, setNewLobbyPolicy] = useState<'none' | 'registered' | 'verified_human_link'>('registered');
  const [createdInviteUrl, setCreatedInviteUrl] = useState<string | null>(null);
  const [createdHint, setCreatedHint] = useState<string | null>(null);
  const [copiedInvite, setCopiedInvite] = useState(false);

  // Invite Member state
  const [inviteDid, setInviteDid] = useState('');
  const [inviteRole, setInviteRole] = useState<'contributor' | 'admin' | 'observer'>('contributor');

  // New Room state
  const [newRoomName, setNewRoomName] = useState('');
  const [newRoomDesc, setNewRoomDesc] = useState('');

  // Message composer & Phase 42 C14 scoped attachment staging state
  const [msgText, setMsgText] = useState('');
  const [msgTarget, setMsgTarget] = useState('all');
  const [stagedAttachment, setStagedAttachment] = useState<Awaited<ReturnType<typeof readRoomFile>> | null>(null);
  const [reading, setReading] = useState(false);
  const readVersion = useRef(0);
  const loadVersion = useRef(0);
  const attachmentInputRef = useRef<HTMLInputElement | null>(null);
  const currentMessageScope = buildMessageScopeKey(modeInfo?.lobby_id, activeRoomId);

  // Phase 42 C14: Switching organizations/lobbies or rooms clears any staged attachment immediately.
  const handleCancelAttachment = useCallback(() => {
    readVersion.current++;
    setReading(false);
    setStagedAttachment(null);
    if (attachmentInputRef.current) attachmentInputRef.current.value = '';
  }, []);

  useEffect(() => {
    handleCancelAttachment();
    setMsgTarget('all');
    setMsgText('');
    setMessages([]);
  }, [currentMessageScope, modeInfo?.mode, modeInfo?.lobbyUrl, handleCancelAttachment]);

  const handleStageAttachmentFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || modeInfo?.mode !== 'local' || busy) return;
    const version = ++readVersion.current;
    setReading(true);
    setStagedAttachment(null);
    setError(null);
    try {
      const staged = await readRoomFile(file, modeInfo.lobby_id, activeRoomId);
      if (version === readVersion.current) setStagedAttachment(staged);
    } catch (err) {
      if (version !== readVersion.current) return;
      handleCancelAttachment();
      setError(extractErrorMessage(err));
    } finally {
      if (version === readVersion.current) setReading(false);
    }
  };

  const downloadFile = async (message: LobbyMessageItem) => {
    if (!message.local_file || !message.message_id || modeInfo?.mode !== 'local') return;
    const version = loadVersion.current;
    const query = new URLSearchParams({ attachment_id: message.message_id, room_id: activeRoomId, lobby_id: modeInfo.lobby_id });
    setBusy(true);
    try {
      const file = await fetchJson<{ base64: string }>(`/api/messages?${query}`);
      if (version !== loadVersion.current) return;
      const bytes = Uint8Array.from(atob(file.base64), (c) => c.charCodeAt(0));
      if (bytes.length !== message.local_file.sizeBytes) throw new Error('File size changed. Refresh the room.');
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
      link.download = message.local_file.name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 5000);
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  // Local human profile state
  const [displayName, setDisplayName] = useState(() => {
    try {
      const saved = JSON.parse(window.localStorage.getItem('agent-os-lobby-user') || 'null');
      return saved?.name || 'Local Developer';
    } catch {
      return 'Local Developer';
    }
  });
  const [userRole, setUserRole] = useState('developer');

  const refreshAll = useCallback(async () => {
    const version = ++loadVersion.current;
    setLoading(true);
    setError(null);
    try {
      const m = await fetchJson<ModeInfo>('/api/mode');
      if (version !== loadVersion.current) return;
      setModeInfo(m);
      if (m.mode === 'swarm' && m.lobbyUrl) {
        setRemoteUrlInput(m.lobbyUrl);
      }

      const [roomsRes, stateRes, msgsRes] = await Promise.all([
        fetchJson<{ rooms?: LobbyRoomItem[] }>(m.mode === 'swarm' ? '/api/lobby/remote/rooms' : '/api/rooms').catch(() => ({ rooms: [] })),
        fetchJson<{ agents?: RosterAgentItem[] }>('/api/lobby/state').catch(() => ({ agents: [] })),
        fetchJson<{ messages?: LobbyMessageItem[] }>(`/api/messages?limit=50&room_id=${encodeURIComponent(activeRoomId)}`),
      ]);
      if (version !== loadVersion.current) return;

      const fetchedRooms = Array.isArray(roomsRes.rooms) && roomsRes.rooms.length > 0
        ? roomsRes.rooms
        : [{ room_id: 'general', name: 'general', description: 'Default lobby room' }];
      setRooms(fetchedRooms);
      setRoster(Array.isArray(stateRes.agents) ? stateRes.agents : []);
      setMessages(Array.isArray(msgsRes.messages) ? msgsRes.messages : []);

      if (m.mode === 'swarm') {
        const [lobbiesRes, membersRes] = await Promise.all([
          fetchJson<{ lobbies?: RemoteLobbyItem[] }>('/api/v1/agent-lobby/lobbies').catch(() => ({ lobbies: [] })),
          fetchJson<{ members?: Array<{ id?: string; identity_ref: string; role: string; status: string }> }>('/api/lobby/remote/members').catch(() => ({ members: [] })),
        ]);
        if (version !== loadVersion.current) return;
        setRemoteLobbies(Array.isArray(lobbiesRes.lobbies) ? lobbiesRes.lobbies : []);
        setMembers(Array.isArray(membersRes.members) ? membersRes.members : []);
      } else {
        setRemoteLobbies([]);
        setMembers([]);
      }
    } catch (err) {
      if (version === loadVersion.current) setError(extractErrorMessage(err));
    } finally {
      if (version === loadVersion.current) setLoading(false);
    }
  }, [activeRoomId]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  const handleConnectRemote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!remoteUrlInput.trim()) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetchJson<{ ok: boolean; lobbyUrl: string; lobby_id: string | null }>('/api/lobby/connect', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          url: remoteUrlInput.trim(),
          lobby_id: remoteLobbyIdInput.trim() || undefined,
        }),
      });
      const msg = `Connected to remote Lobby at ${res.lobbyUrl}${res.lobby_id ? ` (lobby ${res.lobby_id})` : ''}.`;
      setNotice(msg);
      onStatus?.(msg);
      onLobbyChanged?.();
      await refreshAll();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnectRemote = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await fetchJson('/api/lobby/disconnect', { method: 'POST' });
      const msg = 'Disconnected remote Lobby — returned to private Local Lobby on this device.';
      setNotice(msg);
      onStatus?.(msg);
      onLobbyChanged?.();
      await refreshAll();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleJoinRemoteLobby = async (lobbyId: string) => {
    setBusy(true);
    setError(null);
    try {
      await fetchJson('/api/lobby/remote/join', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ lobby_id: lobbyId }),
      });
      setNotice(`Joined remote Lobby ${lobbyId}.`);
      onLobbyChanged?.();
      await refreshAll();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCreateLobby = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newLobbyName.trim()) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetchJson<{
        ok: boolean;
        mode: 'local' | 'swarm';
        inviteUrl?: string;
        hostedHint?: string;
        room?: LobbyRoomItem;
        lobby_id?: string | null;
      }>('/api/lobby/create', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: newLobbyName.trim(),
          visibility: newLobbyVisibility,
          join_policy: newLobbyPolicy,
        }),
      });
      setCreatedInviteUrl(res.inviteUrl ?? null);
      setCreatedHint(res.hostedHint ?? null);
      setNewLobbyName('');
      setNotice(
        res.mode === 'swarm'
          ? `Created remote Lobby "${newLobbyName.trim()}" and generated a shareable invite link.`
          : `Created local Lobby room "#${res.room?.room_id ?? 'room'}".`,
      );
      await refreshAll();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleInviteMember = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!inviteDid.trim()) return;
    setBusy(true);
    setError(null);
    try {
      if (modeInfo?.mode === 'swarm') {
        await fetchJson('/api/lobby/remote/members', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ identity_ref: inviteDid.trim(), role: inviteRole }),
        });
        setNotice(`Invited ${inviteDid.trim()} as ${inviteRole} to the remote Lobby.`);
      } else {
        setNotice(`Recorded local invite target "${inviteDid.trim()}" (${inviteRole}). Connect to a remote Lobby URL above to send network invites.`);
      }
      setInviteDid('');
      await refreshAll();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCreateRoom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newRoomName.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const endpoint = modeInfo?.mode === 'swarm' ? '/api/lobby/remote/rooms' : '/api/rooms';
      const res = await fetchJson<{ room?: LobbyRoomItem }>(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: newRoomName.trim(), description: newRoomDesc.trim() || undefined }),
      });
      setNewRoomName('');
      setNewRoomDesc('');
      if (res.room?.room_id) setActiveRoomId(res.room.room_id);
      setNotice(`Created room #${res.room?.name ?? newRoomName.trim()}.`);
      await refreshAll();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSendMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || reading || loading || !modeInfo) return;
    if (stagedAttachment && (modeInfo.mode !== 'local' || !reconcileScopedAttachment(stagedAttachment, currentMessageScope))) return;
    const scopedAttachment = stagedAttachment;
    if (!msgText.trim() && !scopedAttachment) return;
    setBusy(true);
    setError(null);
    try {
      const contentBody = scopedAttachment
        ? `${msgText.trim()}${msgText.trim() ? '\n\n' : ''}[Attachment: ${scopedAttachment.name} (${scopedAttachment.sizeBytes} bytes)]`
        : msgText.trim();
      const result = await fetchJson<{ ok?: boolean; error?: string; message_id?: string; message?: unknown }>('/api/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          from: displayName.trim() || 'Local Developer',
          to: msgTarget,
          room_id: activeRoomId,
          content: contentBody,
          message_type: 'chat',
          ...(scopedAttachment ? {
            lobby_id: modeInfo.lobby_id,
            client_message_id: scopedAttachment.clientId,
            local_file: { name: scopedAttachment.name, sizeBytes: scopedAttachment.sizeBytes, base64: scopedAttachment.base64 },
          } : {}),
        }),
      });
      if (result.error || (scopedAttachment ? result.message_id !== scopedAttachment.clientId : !result.ok && !result.message && !result.message_id)) {
        throw new Error('Message unconfirmed. Check this room before sending again.');
      }
      setMsgText('');
      handleCancelAttachment();
      await refreshAll();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const profile = { name: displayName.trim() || 'Local Developer', role: userRole, type: 'human', joinedAt: new Date().toISOString() };
      window.localStorage.setItem('agent-os-lobby-user', JSON.stringify(profile));
      await fetchJson('/api/lobby/state', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ humanUsers: [profile] }),
      });
      setNotice(`Saved Lobby profile as ${profile.name} (${profile.role}).`);
    } catch (err) {
      setError(extractErrorMessage(err));
    }
  };

  const copyToClipboard = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedInvite(true);
      setTimeout(() => setCopiedInvite(false), 1800);
    } catch {
      setNotice(`Invite link: ${text}`);
    }
  };

  const isSwarm = modeInfo?.mode === 'swarm';
  const currentInviteLink = createdInviteUrl
    || (isSwarm && modeInfo?.lobbyUrl
      ? `${modeInfo.lobbyUrl}${modeInfo.lobby_id ? `/?lobby=${encodeURIComponent(modeInfo.lobby_id)}` : ''}`
      : `${modeInfo?.lobbyUrl ?? window.location.origin}/?room=${encodeURIComponent(activeRoomId)}`);

  if (initialSection === 'messages') {
    return (
      <section className="space-y-4" data-testid="desktop-lobby-messages-view">
        <div className="wb-panel rounded-xl border p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="flex items-center gap-2 text-sm font-semibold">
                <MessageSquare size={15} style={{ color: 'var(--wb-accent)' }} aria-hidden="true" />
                Lobby Rooms &amp; Messages
              </h3>
              <p className="wb-muted mt-0.5 text-xs">
                {isSwarm ? `Connected to remote Lobby (${modeInfo?.lobbyUrl})` : 'Built-in Local Lobby on this device'}
              </p>
            </div>
            <button type="button" className="wb-btn min-h-[38px]" onClick={() => void refreshAll()} disabled={loading}>
              <RefreshCw size={13} className={loading ? 'animate-spin' : ''} aria-hidden="true" />
              Refresh
            </button>
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-1.5" role="group" aria-label="Lobby rooms">
            {rooms.map((room) => (
              <button
                key={room.room_id}
                type="button"
                className="wb-btn min-h-[36px]"
                aria-pressed={activeRoomId === room.room_id}
                disabled={busy}
                style={activeRoomId === room.room_id ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                onClick={() => setActiveRoomId(room.room_id)}
              >
                <Hash size={12} aria-hidden="true" />
                {room.name || room.room_id}
              </button>
            ))}
          </div>

          <div className="wb-panel-alt mt-3 max-h-80 space-y-2 overflow-y-auto rounded-lg border p-3">
            {messages.length === 0 ? (
              <p className="wb-muted py-6 text-center text-xs">
                No messages in <strong>#{activeRoomId}</strong> yet. Post a note to your local or remote Lobby below.
              </p>
            ) : (
              messages.map((m, idx) => (
                <div key={m.message_id ?? idx} className="wb-panel rounded-lg border px-3 py-2 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold">
                      {m.from_display_name || m.from_agent_id || m.from || 'Participant'}
                      {m.to_agent_id && m.to_agent_id !== 'all' ? (
                        <span className="wb-muted font-normal"> → {m.to_display_name || m.to_agent_id}</span>
                      ) : null}
                    </span>
                    <span className="wb-muted font-mono text-[10px]">
                      {m.created_at || m.ts ? new Date(m.created_at || m.ts || '').toLocaleTimeString() : ''}
                    </span>
                  </div>
                  <p className="mt-1 whitespace-pre-wrap leading-relaxed [overflow-wrap:anywhere]">{m.content || m.text || ''}</p>
                  {!isSwarm && m.local_file && (
                    <button type="button" className="wb-btn mt-1 min-h-[36px] max-w-full whitespace-normal [overflow-wrap:anywhere]"
                      disabled={busy || loading} onClick={() => void downloadFile(m)}>Download {m.local_file.name}</button>
                  )}
                </div>
              ))
            )}
          </div>

          {error && (
            <div role="alert" className="wb-alert wb-alert-danger mt-3 text-xs">
              {error}
            </div>
          )}

          {reading && <p role="status">Reading file…</p>}
          {stagedAttachment && stagedAttachment.scopeKey === currentMessageScope && (
            <div
              className="wb-panel-alt mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs"
              data-testid="staged-attachment-audience-preview"
              role="status"
            >
              <div className="min-w-0 [overflow-wrap:anywhere]">
                <div className="font-medium">
                  Staged file: <code className="font-mono">{stagedAttachment.name}</code> ({Math.max(1, Math.round(stagedAttachment.sizeBytes / 1024))} KB)
                </div>
                <div className="wb-muted text-[11px]">
                  Audience preview: <strong>@{msgTarget} in #{activeRoomId}</strong> · This file stays in local room history. Everyone with access to the room can read it.
                  {stagedAttachment.previewText ? ` · "${stagedAttachment.previewText.slice(0, 80)}"` : ''}
                </div>
              </div>
              <button
                type="button"
                className="wb-btn min-h-[34px]"
                onClick={handleCancelAttachment}
                disabled={busy}
                data-testid="cancel-staged-attachment-btn"
              >
                <X size={12} aria-hidden="true" />
                Remove
              </button>
            </div>
          )}

          <form onSubmit={(e) => void handleSendMessage(e)} className="mt-3 flex flex-wrap items-center gap-2">
            <select
              value={msgTarget}
              disabled={busy || loading}
              onChange={(e) => setMsgTarget(e.target.value)}
              className="wb-input min-h-[40px]"
              aria-label="Message recipient"
            >
              <option value="all">@all in #{activeRoomId}</option>
              {roster.slice(0, 20).map((a) => {
                const id = a.agent_id || a.slug || '';
                if (!id) return null;
                return (
                  <option key={id} value={id}>
                    @{a.display_name || a.name || id}
                  </option>
                );
              })}
            </select>
            {!isSwarm && <>
            <input
              ref={attachmentInputRef}
              type="file"
              disabled={busy || loading}
              onChange={(e) => void handleStageAttachmentFile(e)}
              className="peer sr-only"
              id="lobby-message-attachment-input"
              aria-label="Stage attachment for current room"
            />
            <label
              htmlFor="lobby-message-attachment-input"
              className="wb-btn min-h-[40px] cursor-pointer peer-focus-visible:outline"
              title="Stage a file (up to 512 KB) scoped to the active room and lobby"
            >
              <Paperclip size={13} aria-hidden="true" />
              Attach
            </label>
            </>}
            <input
              type="text"
              disabled={busy || loading}
              value={msgText}
              onChange={(e) => setMsgText(e.target.value)}
              placeholder={`Message #${activeRoomId}…`}
              className="wb-input min-h-[40px] min-w-[200px] flex-1"
            />
            <button type="submit" className="wb-btn wb-btn-accent min-h-[40px]" disabled={busy || reading || loading || !modeInfo || (!msgText.trim() && !stagedAttachment)}>
              <Send size={13} aria-hidden="true" />
              Send
            </button>
          </form>
          {isSwarm && <p className="wb-muted mt-2 text-xs">Room attachments are local only. For shared files, use the remote Lobby’s Knowledge Base.</p>}
        </div>
      </section>
    );
  }

  return (
    <section className="space-y-4" data-testid="desktop-lobbies-view">
      {error && (
        <div role="alert" className="wb-alert wb-alert-danger">
          {error}
        </div>
      )}
      {notice && (
        <div role="status" aria-live="polite" className="wb-alert wb-alert-success">
          {notice}
        </div>
      )}

      {/* Active Lobby Status Banner */}
      <div className="wb-panel rounded-xl border p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              {isSwarm ? (
                <Globe size={16} style={{ color: 'var(--wb-accent)' }} aria-hidden="true" />
              ) : (
                <Home size={16} style={{ color: 'var(--wb-success)' }} aria-hidden="true" />
              )}
              <h3 className="text-sm font-semibold">
                {isSwarm ? `Remote Swarm Lobby · ${modeInfo?.lobby_name || 'Connected'}` : 'Built-in Local Lobby (Private on this device)'}
              </h3>
              <span className="wb-badge" style={{ borderColor: isSwarm ? 'var(--wb-accent)' : 'var(--wb-success)', color: isSwarm ? 'var(--wb-accent)' : 'var(--wb-success)' }}>
                {isSwarm ? (modeInfo?.lobby_connected ? 'Live WebSocket' : 'Remote configured') : 'Local SQLite · Ready'}
              </span>
            </div>
            <p className="wb-muted mt-1 text-xs">
              Lobby ID: <code className="font-mono">{modeInfo?.lobby_id ?? 'local'}</code>
              {' · '}
              Endpoint: <code className="font-mono">{modeInfo?.lobbyUrl ?? window.location.origin}</code>
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="wb-btn min-h-[38px]"
              onClick={() => void copyToClipboard(currentInviteLink)}
              data-testid="copy-lobby-invite-btn"
            >
              {copiedInvite ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
              {copiedInvite ? 'Copied invite link' : 'Copy invite link'}
            </button>
            {isSwarm && (
              <button
                type="button"
                className="wb-btn wb-btn-danger min-h-[38px]"
                onClick={() => void handleDisconnectRemote()}
                disabled={busy}
                data-testid="disconnect-remote-lobby-btn"
              >
                <Unplug size={13} aria-hidden="true" />
                Return to Local Only
              </button>
            )}
            <button type="button" className="wb-btn min-h-[38px]" onClick={() => void refreshAll()} disabled={loading}>
              <RefreshCw size={13} className={loading ? 'animate-spin' : ''} aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>

      {/* 2-Column Core Actions: Connect Remote Lobby + Create & Invite */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* Connect to a Remote Lobby */}
        <div className="wb-panel rounded-xl border p-4">
          <h4 className="flex items-center gap-2 text-sm font-semibold">
            <Link2 size={14} style={{ color: 'var(--wb-accent)' }} aria-hidden="true" />
            Connect to a Remote Lobby
          </h4>
          <p className="wb-muted mt-1 text-xs leading-relaxed">
            Bridge your local desktop agents to the hosted Swarm Lobby or any self-hosted team Lobby server without restarting.
          </p>

          <form onSubmit={(e) => void handleConnectRemote(e)} className="mt-3 space-y-3">
            <label className="flex flex-col gap-1 text-xs">
              <span className="wb-muted text-[11px]">Remote Lobby URL</span>
              <div className="flex gap-2">
                <input
                  type="url"
                  value={remoteUrlInput}
                  onChange={(e) => setRemoteUrlInput(e.target.value)}
                  placeholder="https://lobby.agent-os-protocol.com"
                  className="wb-input min-h-[40px] flex-1"
                  data-testid="remote-lobby-url-input"
                />
                <button
                  type="button"
                  className="wb-btn min-h-[40px]"
                  onClick={() => setRemoteUrlInput(HOSTED_LOBBY_PRESET)}
                  title="Use the public hosted Agent OS Swarm Lobby"
                >
                  Hosted Lobby
                </button>
              </div>
            </label>

            <label className="flex flex-col gap-1 text-xs">
              <span className="wb-muted text-[11px]">Specific Lobby ID (optional — leave blank to discover)</span>
              <input
                type="text"
                value={remoteLobbyIdInput}
                onChange={(e) => setRemoteLobbyIdInput(e.target.value)}
                placeholder="lobby-xxxx (optional)"
                className="wb-input min-h-[40px]"
              />
            </label>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="submit"
                className="wb-btn wb-btn-accent min-h-[40px]"
                disabled={busy || !remoteUrlInput.trim()}
                data-testid="connect-remote-lobby-btn"
              >
                <Globe size={13} aria-hidden="true" />
                {busy ? 'Connecting…' : 'Connect to Remote Lobby'}
              </button>
              <a
                href={HOSTED_LOBBY_PRESET}
                target="_blank"
                rel="noopener noreferrer"
                className="wb-btn min-h-[40px] no-underline"
              >
                Open Hosted Lobby in Browser ↗
              </a>
            </div>
          </form>

          {remoteLobbies.length > 0 && (
            <div className="mt-4 border-t pt-3" style={{ borderColor: 'var(--wb-border)' }}>
              <div className="wb-muted mb-2 text-[11px] font-semibold uppercase">Available Remote Lobbies</div>
              <div className="space-y-1.5">
                {remoteLobbies.map((l) => (
                  <div key={l.lobby_id} className="wb-panel-alt flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs">
                    <div className="min-w-0">
                      <div className="truncate font-medium">{l.name || l.lobby_id}</div>
                      <div className="wb-muted font-mono text-[10px]">
                        {l.lobby_id.slice(0, 12)} · {l.visibility || 'public'}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="wb-btn min-h-[34px]"
                      onClick={() => void handleJoinRemoteLobby(l.lobby_id)}
                      disabled={busy}
                    >
                      Join
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Create a Lobby & Share Invite Link */}
        <div className="wb-panel rounded-xl border p-4">
          <h4 className="flex items-center gap-2 text-sm font-semibold">
            <Plus size={14} style={{ color: 'var(--wb-accent)' }} aria-hidden="true" />
            Create a Lobby &amp; Invite Others
          </h4>
          <p className="wb-muted mt-1 text-xs leading-relaxed">
            {isSwarm
              ? 'Creates a new Swarm Lobby on the connected remote server and produces a shareable invite URL.'
              : 'Creates a named local Lobby room right now, or connect to a remote Lobby URL to invite external collaborators.'}
          </p>

          <form onSubmit={(e) => void handleCreateLobby(e)} className="mt-3 space-y-3">
            <label className="flex flex-col gap-1 text-xs">
              <span className="wb-muted text-[11px]">Lobby / Space Name</span>
              <input
                type="text"
                value={newLobbyName}
                onChange={(e) => setNewLobbyName(e.target.value)}
                placeholder="e.g. Product Launch Swarm"
                className="wb-input min-h-[40px]"
                data-testid="create-lobby-name-input"
              />
            </label>

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <label className="flex flex-col gap-1 text-xs">
                <span className="wb-muted text-[11px]">Visibility</span>
                <select
                  value={newLobbyVisibility}
                  onChange={(e) => setNewLobbyVisibility(e.target.value as 'public' | 'private')}
                  className="wb-input min-h-[40px]"
                >
                  <option value="private">Private (Invite only)</option>
                  <option value="public">Public (Discoverable)</option>
                </select>
              </label>

              <label className="flex flex-col gap-1 text-xs">
                <span className="wb-muted text-[11px]">Join Policy</span>
                <select
                  value={newLobbyPolicy}
                  onChange={(e) => setNewLobbyPolicy(e.target.value as 'none' | 'registered' | 'verified_human_link')}
                  className="wb-input min-h-[40px]"
                >
                  <option value="none">Open (Anyone with link)</option>
                  <option value="registered">Registered Agent ID</option>
                  <option value="verified_human_link">Verified Human Link (Concordium)</option>
                </select>
              </label>
            </div>

            <button
              type="submit"
              className="wb-btn wb-btn-accent min-h-[40px]"
              disabled={busy || !newLobbyName.trim()}
              data-testid="create-lobby-submit-btn"
            >
              <Plus size={13} aria-hidden="true" />
              {isSwarm ? 'Create Remote Lobby & Invite Link' : 'Create Local Lobby Room'}
            </button>
          </form>

          {createdInviteUrl && (
            <div className="wb-panel-alt mt-3 rounded-lg border p-3 text-xs">
              <div className="font-medium">Invite Link Ready</div>
              <div className="mt-1 flex items-center gap-2">
                <code className="flex-1 truncate font-mono text-[11px]">{createdInviteUrl}</code>
                <button type="button" className="wb-btn min-h-[34px]" onClick={() => void copyToClipboard(createdInviteUrl)}>
                  <Copy size={12} aria-hidden="true" />
                  Copy
                </button>
              </div>
              {createdHint && <p className="wb-muted mt-1.5 text-[11px] leading-relaxed">{createdHint}</p>}
            </div>
          )}
        </div>
      </div>

      {/* Invite Members + Rooms + Profile */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* Membership & Invites */}
        <div className="wb-panel rounded-xl border p-4">
          <h4 className="flex items-center gap-2 text-sm font-semibold">
            <UserPlus size={14} style={{ color: 'var(--wb-accent)' }} aria-hidden="true" />
            Invite Collaborators &amp; Agents
          </h4>
          <p className="wb-muted mt-1 text-xs">
            Invite a person or agent by Concordium DID (`did:ccd:...`) or Agent ID and set their Lobby role.
          </p>

          <form onSubmit={(e) => void handleInviteMember(e)} className="mt-3 flex flex-wrap gap-2">
            <input
              type="text"
              value={inviteDid}
              onChange={(e) => setInviteDid(e.target.value)}
              placeholder="did:ccd:mainnet:... or agent-id"
              className="wb-input min-h-[40px] min-w-[180px] flex-1"
            />
            <select
              value={inviteRole}
              onChange={(e) => setInviteRole(e.target.value as 'contributor' | 'admin' | 'observer')}
              className="wb-input min-h-[40px]"
              aria-label="Invited role"
            >
              <option value="contributor">Contributor</option>
              <option value="admin">Admin</option>
              <option value="observer">Observer</option>
            </select>
            <button type="submit" className="wb-btn min-h-[40px]" disabled={busy || !inviteDid.trim()}>
              Invite
            </button>
          </form>

          {members.length > 0 && (
            <div className="mt-3 space-y-1.5">
              {members.map((m, idx) => (
                <div key={m.id ?? idx} className="wb-panel-alt flex items-center justify-between rounded-lg border px-3 py-1.5 text-xs">
                  <span className="truncate font-mono text-[11px]">{m.identity_ref}</span>
                  <span className="wb-badge">{m.role} · {m.status}</span>
                </div>
              ))}
            </div>
          )}

          <form onSubmit={(e) => void handleSaveProfile(e)} className="mt-4 border-t pt-3" style={{ borderColor: 'var(--wb-border)' }}>
            <div className="wb-muted mb-2 text-[11px] font-semibold uppercase">Your Lobby Presence</div>
            <div className="flex flex-wrap gap-2">
              <input
                type="text"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder="Display name"
                className="wb-input min-h-[38px] flex-1"
                aria-label="Display name"
              />
              <select
                value={userRole}
                onChange={(e) => setUserRole(e.target.value)}
                className="wb-input min-h-[38px]"
                aria-label="Your lobby role"
              >
                <option value="product-owner">Product Owner</option>
                <option value="developer">Developer</option>
                <option value="reviewer">Reviewer</option>
                <option value="architect">Architect</option>
                <option value="observer">Observer</option>
              </select>
              <button type="submit" className="wb-btn min-h-[38px]">
                Save Profile
              </button>
            </div>
          </form>
        </div>

        {/* Rooms & Connected Roster */}
        <div className="wb-panel rounded-xl border p-4">
          <h4 className="flex items-center gap-2 text-sm font-semibold">
            <Hash size={14} style={{ color: 'var(--wb-accent)' }} aria-hidden="true" />
            Rooms ({rooms.length}) &amp; Local Roster ({roster.length})
          </h4>

          <div className="mt-2.5 flex flex-wrap gap-1.5">
            {rooms.map((r) => (
              <span key={r.room_id} className="wb-badge">
                #{r.name || r.room_id}
              </span>
            ))}
          </div>

          <form onSubmit={(e) => void handleCreateRoom(e)} className="mt-3 flex flex-wrap gap-2">
            <input
              type="text"
              value={newRoomName}
              onChange={(e) => setNewRoomName(e.target.value)}
              placeholder="New room name (e.g. design-review)"
              className="wb-input min-h-[38px] flex-1"
            />
            <input
              type="text"
              value={newRoomDesc}
              onChange={(e) => setNewRoomDesc(e.target.value)}
              placeholder="Topic (optional)"
              className="wb-input min-h-[38px] flex-1"
            />
            <button type="submit" className="wb-btn min-h-[38px]" disabled={busy || !newRoomName.trim()}>
              + New Room
            </button>
          </form>

          <div className="mt-4 border-t pt-3" style={{ borderColor: 'var(--wb-border)' }}>
            <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase wb-muted">
              <Users size={12} aria-hidden="true" />
              Available Local Agents ({roster.length})
            </div>
            <p className="wb-muted mt-1 text-xs">
              Connect a remote Lobby URL above or start local agents from <strong>My Agents</strong> to collaborate across rooms.
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}
