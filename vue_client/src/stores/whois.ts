// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';
import { socketSend } from '../composables/useSocket.js';
import { dccChatPeer } from '../../../shared/channels.js';
import { foldName } from '../utils/foldName.js';

// Latest `whois_result` per (network, nick), plus the UserProfileModal's open state.
// Keyed by the network's own fold: under rfc1459 the reply can say `foo[m]` for a
// requested `foo{m}`. Lowercased first: ergo declares ascii yet folds `Élan` to `élan`.
function key(networkId: number | string, nick: string) {
  return `${networkId}::${foldName(networkId, (nick || '').toLowerCase())}`;
}

export interface WhoisData {
  nick?: string;
  ident?: string;
  hostname?: string;
  real_name?: string;
  actual_hostname?: string;
  actual_ip?: string;
  server?: string;
  server_info?: string;
  channels?: string;
  modes?: string;
  account?: string;
  registered_nick?: string;
  operator?: string;
  helpop?: string;
  bot?: string;
  secure?: boolean;
  certfp?: string;
  away?: string;
  idle?: number;
  logon?: number;
  error?: string;
  // The reply's lines as the network sent them, on a profile WHOIS.
  raw?: string[];
  [key: string]: unknown;
}

export interface WhoisEntry {
  data: WhoisData;
}

export interface WhoisViewerState {
  open: boolean;
  networkId: number | null;
  nick: string;
}

export const useWhoisStore = defineStore('whois', {
  state: () => ({
    byKey: {} as Record<string, WhoisEntry>,
    viewer: { open: false, networkId: null, nick: '' } as WhoisViewerState,
    // The lookup in flight, if any, so a reopen does not send a second one.
    refreshingKey: null as string | null,
  }),
  getters: {
    entryFor: (state) => (networkId: number | string, nick: string) =>
      state.byKey[key(networkId, nick)] || null,
    // A cached miss is stale while a refresh is out; callers must not report
    // "not on the network" during it (#818).
    isRefreshing: (state) => (networkId: number | string, nick: string) =>
      state.refreshingKey === key(networkId, nick),
  },
  actions: {
    applyResult(networkId: number | string, data: WhoisData) {
      const nick = (data && (data.nick as string)) || '';
      if (!networkId || !nick) return;
      const k = key(networkId, nick);
      this.byKey[k] = { data };
      // A `not_found` error is an answer too; leaving the slot claimed would
      // stop a reopen from retrying (#818).
      if (this.refreshingKey === k) this.refreshingKey = null;
    },
    openViewer(networkId: number | string, rawNick: string) {
      if (!networkId || !rawNick) return;
      // A `=bob` DCC chat target means bob. Normalized here because a `raw`
      // line bypasses ircManager's `=` guards and would send `WHOIS =bob`.
      const nick = dccChatPeer(rawNick);
      const k = key(networkId, nick);
      this.viewer = { open: true, networkId: Number(networkId), nick };
      // Claim the slot only if the WHOIS went out: socketSend returns false
      // with no live socket, and no reply would ever free the slot.
      if (this.refreshingKey !== k) {
        // `profile` keeps the reply's lines out of the server buffer.
        if (socketSend({ type: 'raw', networkId, line: `WHOIS ${nick}`, profile: true })) {
          this.refreshingKey = k;
        }
      }
    },
    closeViewer() {
      this.viewer = { open: false, networkId: null, nick: '' };
      this.refreshingKey = null;
    },
  },
});
