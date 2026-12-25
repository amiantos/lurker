// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';
import { socketSend } from '../composables/useSocket.js';
import { parseRelayChain, relayedByOf, type RelayParse } from '../../../shared/parseRelay.js';
import { foldName, folderFor } from '../utils/foldName.js';

// Per-(network, nick) relay-bot marks (#277); the server is the source of truth.
// `byKey` is keyed as the server spells its rows. A nick is looked up through
// `folded`, by the network's casemapping.
function key(networkId: number | string, nick: string) {
  return `${networkId}::${(nick || '').toLowerCase()}`;
}

export interface RelayBotEntry {
  /** As the server stores it. Look a nick up through `markOf`, never `byKey`. */
  nick: string;
  /** Envelope template; empty means the built-in defaults. */
  pattern: string;
  /** Fixed source label for a bot whose envelope names none (#1620); empty is none. */
  source: string;
}

export const useRelayBotsStore = defineStore('relayBots', {
  state: () => ({
    // Keyed `networkId::nicklower`; presence of a key is the mark.
    byKey: {} as Record<string, RelayBotEntry>,
  }),
  getters: {
    // A getter, so a `casemapping` frame that arrives after the marks re-keys them.
    folded(state): Record<string, RelayBotEntry> {
      const out: Record<string, RelayBotEntry> = {};
      for (const [k, entry] of Object.entries(state.byKey)) {
        const networkId = k.slice(0, k.indexOf('::'));
        out[`${networkId}::${folderFor(networkId)(entry.nick)}`] = entry;
      }
      return out;
    },
    markOf() {
      // The exact row first: two marks can fold onto one nick, and each still
      // answers to its own.
      return (networkId: number | string, nick: string): RelayBotEntry | undefined =>
        this.byKey[key(networkId, nick)] ??
        this.folded[`${networkId}::${foldName(networkId, nick || '')}`];
    },
    isRelay() {
      return (networkId: number | string, nick: string) => !!this.markOf(networkId, nick);
    },
    // A line as the speaker inside its envelope, or null when it is not a relayed
    // line. A relayed /me comes back with `action` set (#1684). Chained bridges
    // (#801) unwrap while the revealed speaker is itself a marked bot.
    unwrap() {
      return (
        networkId: number | string | null | undefined,
        line: {
          type?: string;
          nick?: string | null;
          self?: boolean;
          text?: string | null;
          // A deleted line's kept text (#1593), which still names the relayed speaker.
          redaction?: { text?: string } | null;
          // What the network said of a RELAYMSG line (#1700).
          relay?: unknown;
        },
      ): RelayParse | null => {
        if (networkId == null || line.self || !line.nick) return null;
        if (line.type !== 'message' && line.type !== 'action') return null;
        // A RELAYMSG line (#1700) needs no mark and has no envelope: the
        // network named the speaker and the bot.
        const relayed = relayedByOf(line.relay);
        if (relayed) {
          return {
            source: relayed.source || null,
            nick: relayed.nick,
            text: line.text || line.redaction?.text || '',
            bot: relayed.bot,
            ...(line.type === 'action' ? { action: true } : {}),
          };
        }
        const mark = (n: string) => this.markOf(networkId, n);
        const outer = mark(line.nick);
        if (!outer) return null;
        const parsed = parseRelayChain(line.text || line.redaction?.text || '', outer, mark);
        return parsed && line.type === 'action' ? { ...parsed, action: true } : parsed;
      };
    },
    listForNetwork: (state) => (networkId: number) => {
      const prefix = `${networkId}::`;
      const out: RelayBotEntry[] = [];
      for (const [k, entry] of Object.entries(state.byKey)) {
        if (k.startsWith(prefix)) out.push({ ...entry });
      }
      return out;
    },
  },
  actions: {
    applySnapshot(networks: any[]) {
      const next: Record<string, RelayBotEntry> = {};
      for (const n of networks || []) {
        if (n?.networkId == null) continue;
        for (const entry of n.relayBots || []) {
          if (!entry?.nick) continue;
          next[key(n.networkId, entry.nick)] = {
            nick: entry.nick,
            pattern: entry.pattern || '',
            source: entry.source || '',
          };
        }
      }
      this.byKey = next;
    },
    applyUpdate(
      networkId: number | string,
      nick: string,
      marked: boolean,
      pattern: string,
      source = '',
    ) {
      if (!networkId || !nick) return;
      const k = key(networkId, nick);
      if (marked) {
        // `nick` is the canonical casing echoed by the server.
        this.byKey[k] = { nick, pattern: pattern || '', source: source || '' };
      } else {
        delete this.byKey[k];
      }
    },
    // An undefined `source` leaves it unchanged. False when the socket is closed.
    setRelay(
      networkId: number | string,
      nick: string,
      marked: boolean,
      pattern = '',
      source?: string,
    ): boolean {
      if (!networkId || !nick) return false;
      // A nick already marked goes out as the server stores it.
      return socketSend({
        type: 'set-relay-bot',
        networkId,
        nick: this.markOf(networkId, nick)?.nick ?? nick,
        marked,
        pattern,
        ...(source === undefined ? {} : { source }),
      });
    },
  },
});
