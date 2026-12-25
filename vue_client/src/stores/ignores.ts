// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';
import { socketSend } from '../composables/useSocket.js';
import {
  compileIgnoreRules,
  evaluateIgnores,
  isMemberHidden,
  channelMutesUnread,
  type IgnoreRule,
  type IgnoreInput,
  type IgnoreVerdict,
} from '../utils/ignoreMatch.js';
import { isChannelTarget } from '../../../shared/channels.js';

// A mute rule carries only these levels (#359).
const MUTE_LEVELS = new Set(['NOUNREAD', 'NONOTIFY']);
function isMuteOnlyLevels(levels: string[]): boolean {
  return levels.length > 0 && levels.every((l) => MUTE_LEVELS.has(l));
}
// Suppress Highlights (#1414) is its own NOHIGHLIGHT-only rule, so ticking the
// box never rewrites a mute rule's levels or expiry.
function isSuppressOnlyLevels(levels: string[]): boolean {
  return levels.length === 1 && levels[0] === 'NOHIGHLIGHT';
}

// Network bucket first, then globals. networkId null on the result = global.
function findMuteRule(
  netList: IgnoreEntry[],
  globalList: IgnoreEntry[],
  networkId: number,
  scopeMatches: (e: IgnoreEntry) => boolean,
  levelsMatch: (levels: string[]) => boolean = isMuteOnlyLevels,
): IgnoreEntryWithNetwork | null {
  // A lapsed timed rule is skipped: the menus no longer show it, and until the
  // server sweeps it (within a minute) a tap would find it and do nothing.
  const now = Date.now();
  const ok = (e: IgnoreEntry) =>
    !e.mask &&
    !e.pattern &&
    !e.isExcept &&
    !lapsed(e, now) &&
    scopeMatches(e) &&
    levelsMatch(e.levels);
  const net = netList.find(ok);
  if (net) return { ...net, networkId };
  const g = globalList.find(ok);
  return g ? { ...g, networkId: null } : null;
}

// Read from every whole-scope silencing rule, not only the ones the menus write.
// A custom flag marks a part of the menu that must not edit: the rules behind
// it are not the one untimed rule the menu writes, and an edit would strand them.
export interface ScopeSilencing {
  levels: string[];
  muteCustom: boolean;
  suppressCustom: boolean;
}
const SILENCING_LEVELS = new Set(['NOUNREAD', 'NONOTIFY', 'NOHIGHLIGHT']);
function lapsed(e: IgnoreEntry, now: number): boolean {
  return !!e.expiresAt && Date.parse(e.expiresAt) <= now;
}
function silencingAt(
  netList: IgnoreEntry[],
  globalList: IgnoreEntry[],
  scopeMatches: (e: IgnoreEntry) => boolean,
  now: number = Date.now(),
): ScopeSilencing {
  const levels = new Set<string>();
  let mutes = 0;
  let suppresses = 0;
  let muteCustom = false;
  let suppressCustom = false;
  for (const e of [...netList, ...globalList]) {
    if (e.mask || e.pattern || e.isExcept || !scopeMatches(e)) continue;
    if (!e.levels.length || !e.levels.every((l) => SILENCING_LEVELS.has(l))) continue;
    if (lapsed(e, now)) continue;
    for (const l of e.levels) levels.add(l);
    const timed = !!e.expiresAt;
    if (isSuppressOnlyLevels(e.levels)) {
      suppresses += 1;
      if (timed) suppressCustom = true;
    } else if (isMuteOnlyLevels(e.levels)) {
      mutes += 1;
      if (timed || !e.levels.includes('NONOTIFY')) muteCustom = true;
    } else {
      muteCustom = true;
      suppressCustom = true;
    }
  }
  if (mutes > 1) muteCustom = true;
  if (suppresses > 1) suppressCustom = true;
  return { levels: [...levels], muteCustom, suppressCustom };
}

// Ignore rules (#301, #350). The server is the source of truth; filtering is
// client-side, so /unignore reveals hidden rows without a backlog reload.
// The effective set for a network is global ∪ that network's rules.

export interface IgnoreEntry extends IgnoreRule {
  id: number;
  createdAt: string;
}

export interface IgnoreEntryWithNetwork extends IgnoreEntry {
  // null = a global rule.
  networkId: number | null;
}

type Compiled = ReturnType<typeof compileIgnoreRules>;

// Keyed by array identity: applySnapshot/applyUpdate assign fresh arrays.
const compiledCache = new WeakMap<object, Compiled>();
function compiledFor(list: IgnoreEntry[]): Compiled {
  let c = compiledCache.get(list);
  if (!c) {
    c = compileIgnoreRules(list);
    compiledCache.set(list, c);
  }
  return c;
}

// Stable identity, so mergedCache hits for a network with no rules of its own.
const EMPTY: IgnoreEntry[] = [];

const mergedCache = new Map<number, { g: IgnoreEntry[]; n: IgnoreEntry[]; c: Compiled }>();
function mergedCompiled(globalList: IgnoreEntry[], netList: IgnoreEntry[], key: number): Compiled {
  const hit = mergedCache.get(key);
  if (hit && hit.g === globalList && hit.n === netList) return hit.c;
  let c: Compiled;
  if (globalList.length === 0) c = compiledFor(netList);
  else if (netList.length === 0) c = compiledFor(globalList);
  else c = [...compiledFor(globalList), ...compiledFor(netList)];
  mergedCache.set(key, { g: globalList, n: netList, c });
  return c;
}

export const useIgnoresStore = defineStore('ignores', {
  state: () => ({
    byNetwork: {} as Record<number | string, IgnoreEntry[]>,
    global: [] as IgnoreEntry[],
  }),
  getters: {
    // A network's own rules, excluding globals.
    masksFor: (state) => (networkId: number | string) =>
      state.byNetwork[networkId] || state.byNetwork[Number(networkId)] || EMPTY,

    // networkId may arrive as a string: Vue templates often stringify keys.
    evaluate:
      (state) =>
      (networkId: number | string, ctx: IgnoreInput): IgnoreVerdict => {
        const nid = Number(networkId);
        const net = state.byNetwork[nid] || EMPTY;
        const g = state.global;
        if (g.length === 0 && net.length === 0)
          return { hide: false, nohilight: false, nonotify: false };
        return evaluateIgnores(mergedCompiled(g, net, nid), ctx);
      },

    // Whether a whole-buffer NOUNREAD rule covers this channel or DM, network-wide
    // and global rules included (#359).
    bufferMutesUnread:
      (state) =>
      (networkId: number | string, target: string): boolean => {
        const nid = Number(networkId);
        const net = state.byNetwork[nid] || EMPTY;
        const g = state.global;
        if (g.length === 0 && net.length === 0) return false;
        return channelMutesUnread(mergedCompiled(g, net, nid), target);
      },

    // Globals count too: global is the default scope of a typed /ignore.
    bufferMuteRule:
      (state) =>
      (networkId: number | string, target: string): IgnoreEntryWithNetwork | null => {
        const nid = Number(networkId);
        const t = target.toLowerCase();
        return findMuteRule(
          state.byNetwork[nid] || EMPTY,
          state.global,
          nid,
          (e) => e.channels?.length === 1 && e.channels[0].toLowerCase() === t,
        );
      },

    // A global no-channel mute rule covers every network; toggling it from one
    // network's menu removes it globally.
    networkMuteRule:
      (state) =>
      (networkId: number | string): IgnoreEntryWithNetwork | null => {
        const nid = Number(networkId);
        return findMuteRule(
          state.byNetwork[nid] || EMPTY,
          state.global,
          nid,
          (e) => !e.channels || e.channels.length === 0,
        );
      },

    bufferSuppressRule:
      (state) =>
      (networkId: number | string, target: string): IgnoreEntryWithNetwork | null => {
        const nid = Number(networkId);
        const t = target.toLowerCase();
        return findMuteRule(
          state.byNetwork[nid] || EMPTY,
          state.global,
          nid,
          (e) => e.channels?.length === 1 && e.channels[0].toLowerCase() === t,
          isSuppressOnlyLevels,
        );
      },
    networkSuppressRule:
      (state) =>
      (networkId: number | string): IgnoreEntryWithNetwork | null => {
        const nid = Number(networkId);
        return findMuteRule(
          state.byNetwork[nid] || EMPTY,
          state.global,
          nid,
          (e) => !e.channels || e.channels.length === 0,
          isSuppressOnlyLevels,
        );
      },

    bufferSilencing:
      (state) =>
      (networkId: number | string, target: string): ScopeSilencing => {
        const t = target.toLowerCase();
        return silencingAt(
          state.byNetwork[Number(networkId)] || EMPTY,
          state.global,
          (e) => e.channels?.length === 1 && e.channels[0].toLowerCase() === t,
        );
      },
    networkSilencing:
      (state) =>
      (networkId: number | string): ScopeSilencing =>
        silencingAt(
          state.byNetwork[Number(networkId)] || EMPTY,
          state.global,
          (e) => !e.channels || e.channels.length === 0,
        ),

    isHidden:
      (state) =>
      (networkId: number | string, ctx: IgnoreInput): boolean => {
        const nid = Number(networkId);
        const net = state.byNetwork[nid] || EMPTY;
        const g = state.global;
        if (g.length === 0 && net.length === 0) return false;
        return evaluateIgnores(mergedCompiled(g, net, nid), ctx).hide;
      },

    // Honors level, channel and pattern rules, unlike isIgnored. Search result
    // rows carry the text as `body` and omit `type`: they are always chat.
    isMessageHidden:
      (state) =>
      (
        networkId: number | string,
        m: {
          nick?: string | null;
          userhost?: string | null;
          target: string;
          type?: string;
          text?: string | null;
          body?: string | null;
        },
      ): boolean => {
        if (!m.nick) return false;
        const nid = Number(networkId);
        const net = state.byNetwork[nid] || EMPTY;
        const g = state.global;
        if (g.length === 0 && net.length === 0) return false;
        return evaluateIgnores(mergedCompiled(g, net, nid), {
          nick: m.nick,
          userhost: m.userhost ?? null,
          target: m.target,
          text: m.text ?? m.body ?? '',
          type: m.type ?? 'message',
          isDm: !isChannelTarget(m.target) && !m.target.startsWith(':server:'),
        }).hide;
      },

    // For callers with no message context (autocomplete, typing indicator): only
    // a non-except ALL-level rule with no pattern or channel scope counts.
    isIgnored:
      (state) =>
      (networkId: number | string, nick: string, userhost: string): boolean => {
        const nid = Number(networkId);
        const net = state.byNetwork[nid] || EMPTY;
        const g = state.global;
        if (g.length === 0 && net.length === 0) return false;
        return isMemberHidden(mergedCompiled(g, net, nid), nick, userhost || null, '');
      },

    // Only whole-identity ALL rules remove a member from the nicklist.
    isMemberHidden:
      (state) =>
      (
        networkId: number | string,
        nick: string,
        userhost: string | null,
        channel: string,
      ): boolean => {
        const nid = Number(networkId);
        const net = state.byNetwork[nid] || EMPTY;
        const g = state.global;
        if (g.length === 0 && net.length === 0) return false;
        return isMemberHidden(mergedCompiled(g, net, nid), nick, userhost, channel);
      },

    allEntries: (state): IgnoreEntryWithNetwork[] => {
      const out: IgnoreEntryWithNetwork[] = [];
      for (const entry of state.global) out.push({ ...entry, networkId: null });
      for (const [networkId, list] of Object.entries(state.byNetwork)) {
        for (const entry of list || []) out.push({ ...entry, networkId: Number(networkId) });
      }
      return out;
    },
  },
  actions: {
    applySnapshot(networks: any[], globalIgnores: IgnoreEntry[] = []) {
      const next: Record<number | string, IgnoreEntry[]> = {};
      for (const n of networks || []) {
        if (n?.networkId != null) next[n.networkId] = [...(n.ignoredMasks || [])];
      }
      this.byNetwork = next;
      this.global = [...(globalIgnores || [])];
    },
    applyUpdate(networkId: number | string | null, masks: IgnoreEntry[]) {
      if (networkId == null) {
        this.global = [...(masks || [])];
      } else {
        this.byNetwork[networkId] = [...(masks || [])];
      }
    },
    addRule(networkId: number | null, rule: IgnoreRule) {
      socketSend({ type: 'add-ignore', networkId, rule });
    },
    // By mask, the server clears globals and that network. By id, networkId only
    // routes the updated list back to its bucket.
    removeRule(networkId: number | null, by: { id?: number; mask?: string }) {
      if (by.id == null && !by.mask) return;
      socketSend({ type: 'remove-ignore', networkId, id: by.id, mask: by.mask });
    },
    // The server expands a bare mask to an ALL-level rule.
    addMask(networkId: number | null, mask: string) {
      const trimmed = (mask || '').trim();
      if (!trimmed) return;
      socketSend({ type: 'add-ignore', networkId, mask: trimmed });
    },
    removeMask(networkId: number | null, mask: string) {
      const trimmed = (mask || '').trim();
      if (!trimmed) return;
      this.removeRule(networkId, { mask: trimmed });
    },
  },
});
