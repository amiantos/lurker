// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';
import { socketSend } from '../composables/useSocket.js';
import { parseRelayChain, relayedByOf, type RelayParse } from '../../../shared/parseRelay.js';
import { foldName, folderFor } from '../utils/foldName.js';

// Per-(network, nick) relay-bot marks (#277). A marked nick is a relay / bridge
// bot whose messages wrap another person's speech in an envelope; MessageList
// re-attributes those lines to the embedded speaker at render time. Server is
// the source of truth — marks ship over WS and a `relay-bot-updated` echo fans
// out to every session so the mark stays in sync across devices. Keying is
// network-scoped (same nick on different networks may be unrelated bots),
// mirroring nick notes and ignores.
//
// `byKey` is keyed as the server spells its rows. A nick is LOOKED UP through
// `folded`, by the network's casemapping: on an rfc1459 network a bot marked as
// `Bridge[m]` is the one speaking as `bridge{m}`.
function key(networkId: number | string, nick: string) {
  return `${networkId}::${(nick || '').toLowerCase()}`;
}

export interface RelayBotEntry {
  /** The nick as the server stores it: what `/relay list` shows, and what a
   *  write names. Look a nick up through `markOf`, never by `byKey` directly. */
  nick: string;
  /** Custom envelope template; empty string means "use the built-in defaults". */
  pattern: string;
  /** Fixed source label for a bot whose envelope names none (#1620); empty is none. */
  source: string;
  /** Minimum body size in UTF-8 bytes for a split post. Zero or absent disables inference. */
  continuationBytes?: number;
}

export const useRelayBotsStore = defineStore('relayBots', {
  state: () => ({
    // { [networkId::nicklower]: { nick, pattern, source, continuationBytes } } — presence of a key IS the mark.
    byKey: {} as Record<string, RelayBotEntry>,
  }),
  getters: {
    // The marks by network and folded nick. A getter, so a `casemapping` frame
    // that arrives after the marks re-keys them.
    folded(state): Record<string, RelayBotEntry> {
      const out: Record<string, RelayBotEntry> = {};
      for (const [k, entry] of Object.entries(state.byKey)) {
        const networkId = k.slice(0, k.indexOf('::'));
        out[`${networkId}::${folderFor(networkId)(entry.nick)}`] = entry;
      }
      return out;
    },
    // A nick's mark on a network, or undefined when it has none.
    markOf() {
      // The exact row first: two marks can fold onto one nick (rows made before
      // the server matched by casemapping), and each still answers to its own.
      return (networkId: number | string, nick: string): RelayBotEntry | undefined =>
        this.byKey[key(networkId, nick)] ??
        this.folded[`${networkId}::${foldName(networkId, nick || '')}`];
    },
    isRelay() {
      return (networkId: number | string, nick: string) => !!this.markOf(networkId, nick);
    },
    // A RELAYMSG line (#1700) is read first, from what the server stored with
    // it: it comes back with `bot` set, the nick it was sent under being the
    // speaker's relayed name and not the bot's.
    // A line as the speaker inside its envelope, or null when it isn't one: not
    // a message or /me from a marked bot (never a notice, never your own
    // line), or its text isn't an envelope. A relayed /me comes back with
    // `action` set (#1684), whether the bot sent a real one with its envelope
    // inside or spelled it out in a message (`[source] * nick waves`). Chained bridges (#801): keeps unwrapping while the
    // speaker a hop reveals is itself a marked bot, so a relay of a relay lands
    // on the person who spoke rather than on the bridge in between. Everything
    // that shows a relayed line reads it through this — the timeline's rows,
    // search/activity/bookmark rows, and a reply's quote (#996) — so they agree.
    unwrap() {
      return (
        networkId: number | string | null | undefined,
        line: {
          type?: string;
          nick?: string | null;
          self?: boolean;
          text?: string | null;
          // A deleted line's kept words (#1593): its row has no text left, and
          // these still say who the relay was speaking for. Read here, so
          // every view that unwraps names the same person.
          redaction?: { text?: string } | null;
          // What the network said of a RELAYMSG line (#1700).
          relay?: unknown;
        },
      ): RelayParse | null => {
        if (networkId == null || line.self || !line.nick) return null;
        if (line.type !== 'message' && line.type !== 'action') return null;
        // A RELAYMSG line (#1700) needs no mark and has no envelope: the
        // network named the speaker and the bot, and the text is theirs whole.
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
    // The marks on a given network — drives `/relay list`, each under the nick
    // as the server stores it.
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
            continuationBytes: entry.continuationBytes ?? 0,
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
      continuationBytes = 0,
    ) {
      if (!networkId || !nick) return;
      const k = key(networkId, nick);
      if (marked) {
        // `nick` here is the canonical casing echoed by the server.
        this.byKey[k] = { nick, pattern: pattern || '', source: source || '', continuationBytes };
      } else {
        delete this.byKey[k];
      }
    },
    // `source` left out says nothing about it (the menu's toggle); `/relay add`
    // always states one, so re-adding a bot without `-source` clears it. False
    // when nothing went out: the socket is closed.
    setRelay(
      networkId: number | string,
      nick: string,
      marked: boolean,
      changes: Partial<Omit<RelayBotEntry, 'nick'>> = { pattern: '' },
    ): boolean {
      if (!networkId || !nick) return false;
      // A nick already marked goes out as the server stores it, so the write
      // names the row this client is showing.
      return socketSend({
        type: 'set-relay-bot',
        networkId,
        nick: this.markOf(networkId, nick)?.nick ?? nick,
        marked,
        ...changes,
      });
    },
  },
});
