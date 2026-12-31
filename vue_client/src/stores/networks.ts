// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import {
  foldTargetWith,
  normalizeCasemapping,
  type Casemapping,
} from '../../../shared/casemapping.js';
import { defineStore } from 'pinia';
import { api } from '../api.js';
import { socketSend } from '../composables/useSocket.js';
import { useAuthStore } from './auth.js';
import { useBuffersStore } from './buffers.js';
import { dccChatPeer, isDccChatTarget } from '../../../shared/channels.js';
import { effectiveMetadata } from '../../../shared/nickMetadata.js';
import { useNickMetadataStore } from './nickMetadata.js';
import type { MultilineLimits } from '../utils/messageSplit.js';
import { DEFAULT_PREFIX, type ModeSpec, type PrefixMode } from '../../../shared/channelModes.js';

export interface Network {
  id: number;
  name: string;
  host: string;
  port: number;
  nick: string;
  tls: boolean;
  [key: string]: unknown;
}

/** CertFP digests to register with services, never the PEM (#459). `{unusable: true}` is an
 *  attached certificate that does not parse, which blocks the connection. */
export interface ClientCertDigest {
  sha256: string;
  sha1: string;
  sha512: string;
  subject: string;
  validFrom: string;
  validTo: string;
}
export type ClientCertInfo = ClientCertDigest | { unusable: true };

// IRCv3 metadata on a nick (#607). `avatarUrl` is server-minted and opaque, never the origin
// URL; null when the server cannot serve it.
export interface UserMetadataEntry {
  displayName?: string;
  avatarUrl?: string | null;
  pronouns?: string;
  homepage?: string;
  status?: string;
  // `#rrggbb` as sent (#1452); shown adapted to the theme's nick palette.
  color?: string;
  // An IANA zone (#1450).
  tz?: string;
  // A slot of the nick palette the user picked for this nick (#1449). Never
  // from the wire: `effectiveMetadata` sets it, and it is painted ahead of `color`.
  colorSlot?: number;
}

export interface MetadataLimits {
  maxSubs: number | null;
  maxKeys: number | null;
  maxValueBytes: number | null;
  beforeConnect: boolean;
}

export interface PeerPresenceEntry {
  nick: string;
  state: string | null;
  stateAt: string | null;
  awayMessage: string | null;
}

// Self-presence on one network (#994). `message` and `since` stay set after /back so the
// buffer dividers can render the away→back pair.
export interface AwayState {
  active: boolean;
  message: string | null;
  since: string | null;
  autoSet: boolean;
  backAt: string | null;
}

// A message of the user's held in a network's send queue (#1326).
export interface PendingSend {
  id: string;
  target: string;
  kind: 'privmsg' | 'action' | 'notice';
  text: string;
  /** ISO 8601. */
  at?: string;
  /** The idempotency key it was sent under (2.10.0). */
  key?: string;
}

export interface NetworkState {
  networkId: number;
  channels: string[];
  state?: string;
  nick?: string;
  userModes?: string;
  away?: AwayState | null;
  peerPresence?: Record<string, PeerPresenceEntry>;
  // Lowercase nick → services account of a DM peer (#646). Absent from a server that predates it.
  peerAccounts?: Record<string, string>;
  // Keyed by lowercase nick (#607).
  userMetadata?: Record<string, UserMetadataEntry>;
  // The draft/metadata-2 cap's limits; null/absent when the network does not speak it.
  metadataLimits?: MetadataLimits | null;
  // Display nicks of peers with a live DCC chat session. Listed for a disconnected network too:
  // a chat socket outlives the IRC link.
  dccChats?: string[];
  // Peers whose current or last session was over TLS (SCHAT, #1157). The snapshot lists only
  // live ones; ended ones stay here until a plain session with that peer replaces them, so a
  // re-offer suggests `-secure` and does not quietly drop to plain.
  dccSecureChats?: string[];
  // Peers whose DCC chat offer to the user still awaits an answer.
  dccChatOffers?: string[];
  lagMs?: number | null;
  sendPending?: PendingSend[];
  // Advertised draft/multiline limits; null/absent when the cap was not negotiated (#381).
  multilineLimits?: MultilineLimits | null;
  // ISUPPORT CASEMAPPING (#1425); null/absent when never declared (fold with toLowerCase).
  // Read through utils/foldName.
  casemapping?: Casemapping | null;
  // Channel-mode vocabulary parsed from ISUPPORT on the server (#727).
  modeSpec?: ModeSpec | null;
  // Whether the network can carry an IRCv3 reaction (message-tags, echo-message, not denied by
  // CLIENTTAGDENY). False until the registration burst ends.
  canReact?: boolean;
  // Per-direction answers (#1101): adding a reaction, removing one (+draft/unreact), a reply's
  // tag. Absent from a server that predates them; read through tagSupport().
  canAddReaction?: boolean;
  canRemoveReaction?: boolean;
  canReply?: boolean;
  // The network negotiated draft/message-redaction (#1013).
  canRedact?: boolean;
  // Bytes of the user@host as the network relays it, or its upper bound; input to the
  // composer's split estimate (#1043).
  userhostBytes?: number;
}

export interface ActiveBuffer {
  networkId: number;
  target: string;
  network: Network | undefined;
}

/**
 * Whether Lurker holds a connection for this network. `reconnecting` counts: the retry ladder is
 * unbounded and Reconnect only restarts it, so it needs a reachable stop (#785). `connecting` does
 * not: it is set within a double-click of Reconnect, and the second click would disconnect.
 */
export function canDisconnect(state: string | null | undefined): boolean {
  return state === 'connected' || state === 'reconnecting';
}

/**
 * What the network can carry right now; all false unless connected. A network can allow
 * +draft/react and deny +draft/unreact (irc.so's UnrealIRCd, #1101). A server that predates the
 * split sent only canReact, which covers react, unreact and reply.
 */
export function tagSupport(state: NetworkState | null | undefined): {
  react: boolean;
  unreact: boolean;
  reply: boolean;
  redact: boolean;
} {
  if (state?.state !== 'connected') {
    return { react: false, unreact: false, reply: false, redact: false };
  }
  const legacy = !!state.canReact;
  return {
    react: state.canAddReaction ?? legacy,
    unreact: state.canRemoveReaction ?? legacy,
    reply: state.canReply ?? legacy,
    // No legacy fallback: a server that never said cannot redact.
    redact: !!state.canRedact,
  };
}

let fetchAllRead = 0;

// A network's console buffer (`:server:<id>`) is there to be opened from the moment the network
// is listed: one that has never connected has had no frame to announce it.
function announceConsole(network: Network): void {
  const id = network.server_buffer_id;
  if (typeof id === 'number') useBuffersStore().ensure(network.id, `:server:${network.id}`, id);
}

export const useNetworksStore = defineStore('networks', {
  state: () => ({
    networks: [] as Network[],
    states: {} as Record<number | string, NetworkState>,
    activeKey: null as string | null,
    // The buffer last left by clearActive, until the next one is entered. The desktop shell
    // lands back on it (#1527).
    leftKey: null as string | null,
    // Folds made with the socket down, by network id; sent when the next snapshot arrives.
    heldCollapsed: {} as Record<number, boolean>,
    // False until the first fetchAll() resolves: an empty `networks` would otherwise read as
    // "has no networks" and start the first-run flow (#300) on every boot.
    loaded: false,
  }),
  getters: {
    networkById: (state) => (id: number) => state.networks.find((n) => n.id === id) || null,
    // Whether a chat line to this target can go out now. A network the server
    // has given no state for is not one it has said is down. A DCC chat is its
    // own connection and outlives the network's.
    takesChat: (state) => (networkId: number | null | undefined, target: string) => {
      const said = networkId == null ? undefined : state.states[networkId]?.state;
      return typeof said !== 'string' || said === 'connected' || isDccChatTarget(target);
    },
    isFolded: (state) => (id: number) =>
      state.heldCollapsed[id] ?? !!state.networks.find((n) => n.id === id)?.collapsed,
    // Highest rank first; the conventional q/a/o/h/v table until ISUPPORT has arrived.
    prefixFor:
      (state) =>
      (networkId: number | null | undefined): readonly PrefixMode[] =>
        (networkId != null ? state.states[networkId]?.modeSpec?.prefix : null) ?? DEFAULT_PREFIX,
    // For a line shown away from its buffer (a search hit, a quote), where the open buffer's
    // network would be the wrong one.
    isOwnNick:
      (state) =>
      (networkId: number | null | undefined, nick: string | null | undefined): boolean => {
        const net = networkId != null ? state.states[networkId] : null;
        if (!net?.nick || !nick) return false;
        // Inline rather than utils/foldName, which reads this store (#1425).
        return (
          net.nick === nick ||
          foldTargetWith(net.casemapping, net.nick) === foldTargetWith(net.casemapping, nick)
        );
      },
    // A down network's cached rows are stale, so it reports a synthetic 'offline'. Connected with
    // no row is null: unknown, the no-MONITOR case.
    // A `=nick` DCC chat gets null: its socket is peer-to-peer and outlives the IRC link.
    peerFor:
      (state) =>
      (networkId: number | string, nick: string): PeerPresenceEntry | null => {
        if (isDccChatTarget(nick)) return null;
        const netState = state.states[networkId];
        if (netState && netState.state !== 'connected')
          return { nick, state: 'offline', stateAt: null, awayMessage: null };
        return netState?.peerPresence?.[nick.toLowerCase()] ?? null;
      },
    // null: logged out or unknown (#646). undefined: the server predates `peerAccounts`.
    peerAccountFor:
      (state) =>
      (networkId: number | string, nick: string): string | null | undefined => {
        const netState = state.states[networkId];
        if (!netState || netState.state !== 'connected') return null;
        if (!netState.peerAccounts) return undefined;
        return netState.peerAccounts[nick.toLowerCase()] ?? null;
      },
    // What the nick set (#607) with what the user set on them laid over it (#1449); null when
    // there is none.
    metadataFor:
      (state) =>
      (networkId: number | string | null | undefined, nick: string): UserMetadataEntry | null => {
        if (networkId == null || !nick) return null;
        const wire = state.states[networkId]?.userMetadata?.[nick.toLowerCase()] ?? null;
        return effectiveMetadata(wire, useNickMetadataStore().valuesFor(networkId, nick));
      },
    // What the nick set themselves, without the user's overlay.
    wireMetadataFor:
      (state) =>
      (networkId: number | string | null | undefined, nick: string): UserMetadataEntry | null => {
        if (networkId == null || !nick) return null;
        return state.states[networkId]?.userMetadata?.[nick.toLowerCase()] ?? null;
      },
    // Independent of the IRC link's state. Lowercased, not folded by casemapping: the server
    // keys its DCC sessions that way.
    isDccChatLive:
      (state) =>
      (networkId: number | string, target: string): boolean => {
        const peer = dccChatPeer(target).toLowerCase();
        return (state.states[networkId]?.dccChats ?? []).some((n) => n.toLowerCase() === peer);
      },
    // Whether the current or last session with that peer was over TLS (#1157).
    wasDccChatSecure:
      (state) =>
      (networkId: number | string, target: string): boolean => {
        const peer = dccChatPeer(target).toLowerCase();
        return (state.states[networkId]?.dccSecureChats ?? []).some(
          (n) => n.toLowerCase() === peer,
        );
      },
    isDccChatSecure(): (networkId: number | string, target: string) => boolean {
      return (networkId, target) =>
        this.isDccChatLive(networkId, target) && this.wasDccChatSecure(networkId, target);
    },
    activeBuffer(state): ActiveBuffer | null {
      if (!state.activeKey) return null;
      const buf = useBuffersStore().byKey(state.activeKey);
      // Virtual buffers have no IRC send target.
      if (!buf || buf.networkId == null) return null;
      const id = buf.networkId;
      return {
        networkId: id,
        target: buf.target,
        network: state.networks.find((n) => n.id === id),
      };
    },
  },
  actions: {
    async fetchAll() {
      // The newest read wins: a `networks-changed` can start one while another is in flight.
      const read = ++fetchAllRead;
      const { networks } = await api('/api/networks');
      if (read !== fetchAllRead) return;
      this.networks = networks;
      this.loaded = true;
      for (const network of this.networks) announceConsole(network);
    },
    async create(payload: Partial<Network>) {
      const { network } = await api('/api/networks', { method: 'POST', body: payload });
      this.networks.push(network);
      announceConsole(network);
      return network as Network;
    },
    async update(id: number, patch: Partial<Network>) {
      const { network } = await api(`/api/networks/${id}`, { method: 'PATCH', body: patch });
      const idx = this.networks.findIndex((n) => n.id === id);
      if (idx >= 0) this.networks[idx] = network;
      return network as Network;
    },
    // Applied as it is sent (#1432); the server's echo lands on every tab. With the socket down
    // the fold is held in heldCollapsed and not stored.
    setCollapsed(id: number, collapsed: boolean) {
      if (socketSend({ type: 'set-network-collapsed', networkId: id, collapsed })) {
        delete this.heldCollapsed[id];
        this.applyCollapsed(id, collapsed);
      } else {
        this.heldCollapsed[id] = collapsed;
      }
    },
    applyCollapsed(id: number, collapsed: boolean) {
      const net = this.networks.find((n) => n.id === id);
      if (net) net.collapsed = collapsed;
    },
    setHideMuted(id: number, hideMuted: boolean) {
      if (socketSend({ type: 'set-network-hide-muted', networkId: id, hideMuted })) {
        this.applyHideMuted(id, hideMuted);
      }
    },
    applyHideMuted(id: number, hideMuted: boolean) {
      const net = this.networks.find((n) => n.id === id);
      if (net) net.hide_muted = hideMuted;
    },
    // On 409 the server echoes the authoritative list, applied so the UI matches after a
    // concurrent add/delete from another tab.
    async reorder(ids: number[]) {
      try {
        const { networks } = await api('/api/networks/reorder', {
          method: 'POST',
          body: { ids },
        });
        this.networks = networks;
      } catch (err: any) {
        if (err?.status === 409 && Array.isArray(err.data?.networks)) {
          this.networks = err.data.networks;
        }
        throw err;
      }
    },
    // CertFP (#459). The pair never reaches the client; the response carries the digests to
    // register at NickServ.
    async attachCertificate(
      id: number,
      payload: { mode: 'generate' } | { mode: 'import'; cert: string; key: string },
    ) {
      const { network, certificate } = await api(`/api/networks/${id}/certificate`, {
        method: 'POST',
        body: payload,
      });
      const idx = this.networks.findIndex((n) => n.id === id);
      if (idx >= 0) this.networks[idx] = network;
      // Always the readable variant: the route validated the pair.
      return certificate as ClientCertDigest;
    },
    async removeCertificate(id: number) {
      const { network } = await api(`/api/networks/${id}/certificate`, { method: 'DELETE' });
      const idx = this.networks.findIndex((n) => n.id === id);
      if (idx >= 0) this.networks[idx] = network;
    },
    async remove(id: number) {
      await api(`/api/networks/${id}`, { method: 'DELETE' });
      this.networks = this.networks.filter((n) => n.id !== id);
      delete this.states[id];
      if (this.activeBuffer?.networkId === id) this.activeKey = null;
    },
    // Short-circuited client-side for a paused user: these are reachable from the read-only
    // browse view, and the server would 403.
    async connect(id: number) {
      if (useAuthStore().isPaused) return;
      await api(`/api/networks/${id}/connect`, { method: 'POST' });
    },
    async disconnect(id: number, reason?: string) {
      if (useAuthStore().isPaused) return;
      await api(`/api/networks/${id}/disconnect`, {
        method: 'POST',
        ...(reason ? { body: { reason } } : {}),
      });
    },
    async reconnect(id: number) {
      if (useAuthStore().isPaused) return;
      await api(`/api/networks/${id}/reconnect`, { method: 'POST' });
    },
    // Lifecycle hook (lib/bufferLifecycle.ts).
    dropBuffer(key: string) {
      if (this.activeKey === key) this.activeKey = null;
    },
    // A buffer's handle (buffers store), or a virtual buffer's sentinel.
    setActive(key: string) {
      this.activeKey = key;
      this.leftKey = null;
    },
    // Leaves no buffer active without closing anything. An optimistically created buffer (#744)
    // has no server row id, so no URL can name it.
    clearActive() {
      this.leftKey = this.activeKey;
      this.activeKey = null;
    },
    activateVirtual(key: string) {
      this.activeKey = key;
    },
    applySnapshot(networks: NetworkState[]) {
      const map: Record<number | string, NetworkState> = {};
      for (const snap of networks) {
        // The snapshot lists only live secure sessions. Ended ones are kept (#1157) unless it
        // shows a plain session with that peer.
        const has = (list: string[] | undefined, nick: string) =>
          (list ?? []).some((n) => n.toLowerCase() === nick.toLowerCase());
        const remembered = (this.states[snap.networkId]?.dccSecureChats ?? []).filter(
          (n) => !has(snap.dccSecureChats, n) && !has(snap.dccChats, n),
        );
        const next = remembered.length
          ? { ...snap, dccSecureChats: [...(snap.dccSecureChats ?? []), ...remembered] }
          : snap;
        map[snap.networkId] = {
          ...next,
          casemapping: normalizeCasemapping(snap.casemapping) ?? null,
        };
      }
      this.states = map;
      // Sidebar view state rides the snapshot. An older server sends neither field.
      for (const snap of networks as Array<NetworkState & Record<string, unknown>>) {
        if (typeof snap.collapsed === 'boolean')
          this.applyCollapsed(snap.networkId, snap.collapsed);
        if (typeof snap.hideMuted === 'boolean')
          this.applyHideMuted(snap.networkId, snap.hideMuted);
      }
      // After the snapshot's own values, which the held folds are newer than.
      for (const [id, collapsed] of Object.entries(this.heldCollapsed)) {
        this.setCollapsed(Number(id), collapsed);
      }
    },
    applyState(event: any) {
      const existing = this.states[event.networkId] || { networkId: event.networkId, channels: [] };
      this.states[event.networkId] = {
        ...existing,
        state: event.state,
        nick: event.nick || existing.nick,
      };
    },
    applyOwnNick(event: any) {
      const existing = this.states[event.networkId];
      if (!existing || !event.nick) return;
      this.states[event.networkId] = { ...existing, nick: event.nick };
    },
    applyUserMode(event: any) {
      const existing = this.states[event.networkId] || { networkId: event.networkId, channels: [] };
      this.states[event.networkId] = {
        ...existing,
        userModes: typeof event.modes === 'string' ? event.modes : '',
      };
    },
    applyCasemapping(event: any) {
      const existing = this.states[event.networkId] || { networkId: event.networkId, channels: [] };
      // An unknown value must fold as undeclared, not crash the fold.
      this.states[event.networkId] = {
        ...existing,
        casemapping: normalizeCasemapping(event.casemapping) ?? null,
      };
    },
    applyModeSpec(event: any) {
      const existing = this.states[event.networkId] || { networkId: event.networkId, channels: [] };
      this.states[event.networkId] = { ...existing, modeSpec: event.modeSpec ?? null };
    },
    applyReactSupport(event: any) {
      const existing = this.states[event.networkId] || { networkId: event.networkId, channels: [] };
      this.states[event.networkId] = {
        ...existing,
        canReact: !!event.canReact,
        canAddReaction: event.canAddReaction,
        canRemoveReaction: event.canRemoveReaction,
        canReply: event.canReply,
        canRedact: event.canRedact,
      };
    },
    applyLineBudget(event: any) {
      if (typeof event.userhostBytes !== 'number') return;
      const existing = this.states[event.networkId] || { networkId: event.networkId, channels: [] };
      this.states[event.networkId] = { ...existing, userhostBytes: event.userhostBytes };
    },
    applyAwayState(event: any) {
      const existing = this.states[event.networkId] || { networkId: event.networkId, channels: [] };
      this.states[event.networkId] = {
        ...existing,
        away: event.away || null,
      };
    },
    // state ∈ {online, offline, away, back}; keyed by lowercase nick.
    applyPeerPresence(networkId: number | string, nick: string, payload: any) {
      if (!networkId || !nick) return;
      const existing = this.states[networkId] || { networkId: Number(networkId), channels: [] };
      const peerPresence = { ...existing.peerPresence };
      peerPresence[nick.toLowerCase()] = {
        nick,
        state: payload?.state || null,
        stateAt: payload?.stateAt || null,
        awayMessage: payload?.awayMessage || null,
      };
      this.states[networkId] = { ...existing, peerPresence };
    },
    // null forgets the nick (#607). Mutated in place: a SYNC on a big channel is one frame per
    // nick, and replacing the network state for each would recompute every reader of it.
    applyUserMetadata(networkId: number | string, nick: string, values: UserMetadataEntry | null) {
      if (!networkId || !nick) return;
      if (!this.states[networkId]) {
        this.states[networkId] = { networkId: Number(networkId), channels: [] };
      }
      const state = this.states[networkId];
      if (!state.userMetadata) state.userMetadata = {};
      if (values) state.userMetadata[nick.toLowerCase()] = values;
      else delete state.userMetadata[nick.toLowerCase()];
    },
    // null forgets the account (#646).
    applyPeerAccount(networkId: number | string, nick: string, account: string | null) {
      if (!networkId || !nick) return;
      const existing = this.states[networkId] || { networkId: Number(networkId), channels: [] };
      const peerAccounts = { ...existing.peerAccounts };
      if (account) peerAccounts[nick.toLowerCase()] = account;
      else delete peerAccounts[nick.toLowerCase()];
      this.states[networkId] = { ...existing, peerAccounts };
    },
    applyDccChatState(networkId: number | string, nick: string, live: boolean, secure = false) {
      if (!networkId || !nick) return;
      const existing = this.states[networkId] || { networkId: Number(networkId), channels: [] };
      const lower = nick.toLowerCase();
      const others = (existing.dccChats ?? []).filter((n) => n.toLowerCase() !== lower);
      const otherSecure = (existing.dccSecureChats ?? []).filter((n) => n.toLowerCase() !== lower);
      // An ended session keeps its kind on record; a new one sets it.
      const secureChats = !live
        ? (existing.dccSecureChats ?? [])
        : secure
          ? [...otherSecure, nick]
          : otherSecure;
      this.states[networkId] = {
        ...existing,
        dccChats: live ? [...others, nick] : others,
        dccSecureChats: secureChats,
      };
    },
    applyLag(event: any) {
      const existing = this.states[event.networkId] || { networkId: event.networkId, channels: [] };
      const v = event.lagMs;
      this.states[event.networkId] = {
        ...existing,
        lagMs: typeof v === 'number' ? v : null,
      };
    },
    applySendPending(event: any) {
      const pending = event.pending;
      if (typeof pending?.id !== 'string' || typeof pending.target !== 'string') return;
      const existing = this.states[event.networkId] || { networkId: event.networkId, channels: [] };
      const held = existing.sendPending ?? [];
      if (held.some((p) => p.id === pending.id)) return;
      this.states[event.networkId] = {
        ...existing,
        sendPending: [
          ...held,
          {
            id: pending.id,
            target: pending.target,
            kind: pending.kind,
            text: String(pending.text ?? ''),
            at: pending.at,
            ...(typeof pending.key === 'string' ? { key: pending.key } : {}),
          },
        ],
      };
    },
    // Sent by the server once the row that says it went or was dropped is out.
    applySendPendingDone(event: any) {
      const existing = this.states[event.networkId];
      if (!existing?.sendPending?.some((p) => p.id === event.pendingId)) return;
      this.states[event.networkId] = {
        ...existing,
        sendPending: existing.sendPending.filter((p) => p.id !== event.pendingId),
      };
    },
  },
});
