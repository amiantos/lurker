// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { withoutFishKey } from '../lib/commands/fish.js';
import { defineStore } from 'pinia';
import { socketSendWithAck } from '../composables/useSocket.js';
import type { PendingReply } from './replies.js';
import type { DraftReply } from '../../../shared/replies.js';
import { useReplyQuote } from '../composables/useReplyQuote.js';
import { bufferKeyForId, idFor, useBuffersStore } from './buffers.js';

const FLUSH_DEBOUNCE_MS = 500;

function rawKey(networkId: number | string, target: string) {
  return `${networkId}::${target}`;
}

// The open buffer's key. A draft is typed into an open buffer and held under
// its name, but the server names a buffer as its row is spelled (`#Chan` for an
// open `#chan`): by id first, then by the network's fold. With no open buffer,
// the name as given.
function key(networkId: number | string, target: string, bufferId?: number | null) {
  if (typeof bufferId === 'number') {
    const known = bufferKeyForId(bufferId);
    if (known) return known;
  }
  const open = useBuffersStore().findByTarget(networkId, target);
  return rawKey(networkId, open ? open.target : target);
}

// Split on the first `::`: a channel name may hold `::` itself.
function splitKey(k: string): { networkId: number; target: string } | null {
  const at = k.indexOf('::');
  const networkId = Number(k.slice(0, at));
  if (at <= 0 || !Number.isInteger(networkId)) return null;
  return { networkId, target: k.slice(at + 2) };
}

// What the server stores of a pending reply; it resolves nick and excerpt itself.
function replyRef(
  reply: PendingReply | undefined,
): { messageId: number; addressed: boolean } | null {
  return reply ? { messageId: reply.messageId, addressed: !!reply.addressed } : null;
}

// Null for no reply, or for a line the server couldn't resolve (gone, not replyable).
// Named as the timeline quotes it (useReplyQuote): a relay bot's line as the
// person inside it, an ignored nick's line without its text.
export function pendingReplyFrom(
  reply: DraftReply | null | undefined,
  networkId: number | string,
  target: string,
): PendingReply | null {
  if (!reply?.parent) return null;
  const shown = useReplyQuote().shownReply(
    { msgid: '', parent: reply.parent },
    { type: 'message', text: '' },
    Number(networkId),
    target,
  ).parent;
  return {
    messageId: reply.messageId,
    nick: shown?.nick ?? reply.parent.nick,
    type: reply.parent.type,
    text: shown ? shown.text : '',
    self: shown ? shown.self : reply.parent.self,
    addressed: reply.addressed,
  };
}

// Module-local rather than Pinia state: not reactive.
type BufferRef = { networkId: number | string; target: string };
const flushTimers = new Map<string, ReturnType<typeof setTimeout>>();
// Buffers whose local draft the server has not confirmed. Cleared on the
// flush's ACK, not on send: a frame into a dead socket goes nowhere, and the
// snapshot after the reconnect would overwrite what was typed.
const pending = new Map<string, BufferRef>();
// Bumped by every local change, so an ACK can tell whether the text it
// confirms is still current.
const version = new Map<string, number>();
// The version carried by the flush awaiting its ACK.
const inFlight = new Map<string, number>();
// Flushed, but never answered or the server kept nothing. Does not hold off
// another device's update as `pending` does, but a snapshot doesn't overwrite
// it and it is sent again after one.
const unconfirmed = new Map<string, BufferRef>();

// The server's revision of each draft as last seen here, and when the local
// text was typed. Sent with every flush (`base`, `age`): with `base` behind, the
// server refuses the flush (`stale`) if its own draft was typed later.
const baseRev = new Map<string, number>();
const typedAt = new Map<string, number>();

function touch(k: string): void {
  version.set(k, (version.get(k) ?? 0) + 1);
  typedAt.set(k, Date.now());
}

const revOf = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;

// The buffer being IME-composed into, or null. For that buffer, remote updates
// and snapshot seeds are dropped (a write would repaint the textarea under a
// live preedit) and the debounce flush is deferred so raw preedit isn't stored.
let composingKey: string | null = null;

// What a flush tells the server about the text it carries (see baseRev).
function guardFor(k: string): { base?: number; age: number } {
  const base = baseRev.get(k);
  const typed = typedAt.get(k);
  return {
    ...(base === undefined ? {} : { base }),
    age: typed === undefined ? 0 : Math.max(0, Date.now() - typed),
  };
}

export const useDraftStore = defineStore('drafts', {
  state: () => ({
    // `${networkId}::${target}` -> body. Sparse: an unused buffer has no entry.
    drafts: {} as Record<string, string>,
    // The pending reply, same keys. Part of the draft: it syncs and flushes
    // with the text, so a restored `alice: ` keeps its reply.
    replies: {} as Record<string, PendingReply>,
  }),
  getters: {
    forBuffer: (state) => (networkId: number | string, target: string) =>
      state.drafts[key(networkId, target)] || '',
    // A reply with nothing typed yet (on your own line, in a DM) is a draft too.
    hasDraft: (state) => (networkId: number | string, target: string) => {
      const k = key(networkId, target);
      const body = state.drafts[k];
      return (typeof body === 'string' && body.length > 0) || !!state.replies[k];
    },
    replyForKey:
      (state) =>
      (k: string | null | undefined): PendingReply | null =>
        (k && state.replies[k]) || null,
  },
  actions: {
    // Buffers with an unconfirmed local edit keep their local state.
    seed(list: any[]) {
      const next: Record<string, string> = {};
      const nextReplies: Record<string, PendingReply> = {};
      // A held buffer keeps its revision: its text was typed against that.
      const nextRevs = new Map<string, number>();
      const keepRev = (k: string) => {
        const had = baseRev.get(k);
        if (had !== undefined) nextRevs.set(k, had);
      };
      const keep = (k: string) => {
        const existing = this.drafts[k];
        if (typeof existing === 'string' && existing.length > 0) next[k] = existing;
        if (this.replies[k]) nextReplies[k] = this.replies[k];
      };
      if (Array.isArray(list)) {
        for (const d of list) {
          if (!d) continue;
          const k = key(d.networkId, d.target, d.bufferId);
          if (pending.has(k) || unconfirmed.has(k) || k === composingKey) {
            keep(k);
            keepRev(k);
            continue;
          }
          const rev = revOf(d.rev);
          if (rev !== undefined) nextRevs.set(k, rev);
          if (typeof d.body === 'string' && d.body.length > 0) next[k] = d.body;
          const reply = pendingReplyFrom(d.reply, d.networkId, d.target);
          if (reply) nextReplies[k] = reply;
        }
      }
      // Held buffers the snapshot lacks. The composing buffer too:
      // compositionstart fires before the first input event, so it may not be
      // pending yet.
      const held = [...pending.keys(), ...unconfirmed.keys()];
      for (const k of composingKey ? [...held, composingKey] : held) {
        if (next[k] != null || nextReplies[k]) continue;
        keep(k);
        keepRev(k);
      }
      this.drafts = next;
      this.replies = nextReplies;
      baseRev.clear();
      for (const [k, rev] of nextRevs) baseRev.set(k, rev);
      // A snapshot means the socket works: resend whatever was not delivered.
      // A buffer with a debounce running goes when that fires.
      for (const [k, ref] of unconfirmed) pending.set(k, ref);
      unconfirmed.clear();
      for (const [k, ref] of pending) {
        if (flushTimers.has(k) || k === composingKey) continue;
        this.flushBuffer(ref.networkId, ref.target);
      }
    },
    // Fan-out from another tab or device.
    // `reply` undefined: the frame had none (an older server); the local one stays.
    applyRemoteUpdate(
      networkId: number | string,
      target: string,
      body: string,
      reply?: DraftReply | null,
      rev?: number,
      bufferId?: number | null,
    ) {
      const k = key(networkId, target, bufferId);
      // A remote update would repaint the composing textarea and destroy the
      // in-flight word.
      if (k === composingKey) return;
      const text = typeof body === 'string' ? body : '';
      // Held off while local text is unconfirmed, except the server's answer to
      // the flush in flight (sent when it didn't keep the reply): same text.
      if (pending.has(k)) {
        const answersOurs =
          inFlight.get(k) === (version.get(k) ?? 0) && text === (this.drafts[k] || '');
        if (!answersOurs) return;
      }
      // The server has answered with a newer draft for this buffer.
      unconfirmed.delete(k);
      // Only a taken draft moves the revision; a held-off one is weighed by
      // typing time.
      const taken = revOf(rev);
      if (taken !== undefined) baseRev.set(k, taken);
      if (text.length > 0) this.drafts[k] = text;
      else delete this.drafts[k];
      if (reply === undefined) return;
      const pendingReply = pendingReplyFrom(reply, networkId, target);
      if (pendingReply) this.replies[k] = pendingReply;
      else delete this.replies[k];
    },
    // The reply is part of the draft: it flushes with it and holds off remote
    // updates as typing does.
    setReplyForKey(k: string, reply: PendingReply | null) {
      const parts = splitKey(k);
      if (!parts) return;
      if (reply) this.replies[k] = reply;
      else if (this.replies[k]) delete this.replies[k];
      else return;
      touch(k);
      pending.set(k, parts);
      this.scheduleFlush(parts.networkId, parts.target);
    },
    setLocal(networkId: number | string, target: string, body: string) {
      const k = key(networkId, target);
      const text = typeof body === 'string' ? body : '';
      if (text.length > 0) this.drafts[k] = text;
      else delete this.drafts[k];
      touch(k);
      pending.set(k, { networkId, target });
      this.scheduleFlush(networkId, target);
    },
    flushBuffer(networkId: number | string, target: string) {
      const k = key(networkId, target);
      if (!pending.has(k)) return;
      this.sendForBuffer(networkId, target);
    },
    // The server clears its row on close-buffer, so no flush is needed.
    drop(networkId: number | string, target: string) {
      // The name as given: the buffer is already gone, and the twin a refold
      // merge absorbs folds onto the survivor's name (#1425).
      const k = rawKey(networkId, target);
      delete this.drafts[k];
      delete this.replies[k];
      this.clearTimer(k);
      pending.delete(k);
      unconfirmed.delete(k);
      inFlight.delete(k);
      baseRev.delete(k);
      // Bumped, not deleted: an ACK still on its way must not match.
      touch(k);
      typedAt.delete(k);
      if (composingKey === k) composingKey = null;
    },
    // Lifecycle hooks (lib/bufferLifecycle.ts).
    dropBuffer(networkId: number | string | null, target: string) {
      if (networkId == null) return;
      this.drop(networkId, target);
    },
    rekeyBuffer(networkId: number | string | null, from: string, to: string) {
      if (networkId == null) return;
      // The names as given: once the buffer is renamed, `from` under a fold
      // that also matches `to` would resolve to the destination.
      const fromKey = rawKey(networkId, from);
      const toKey = rawKey(networkId, to);
      // Destination wins on a merge collision: any local draft state there
      // drops the source's, mirroring the server's merge.
      const destHasState =
        this.drafts[toKey] != null ||
        this.replies[toKey] != null ||
        pending.has(toKey) ||
        unconfirmed.has(toKey) ||
        flushTimers.has(toKey);
      const fromTimer = flushTimers.get(fromKey);
      if (fromTimer) {
        // The old timeout's closure captured the old name.
        clearTimeout(fromTimer);
        flushTimers.delete(fromKey);
      }
      const fromUnconfirmed = unconfirmed.has(fromKey);
      const fromRev = baseRev.get(fromKey);
      const fromTyped = typedAt.get(fromKey);
      unconfirmed.delete(fromKey);
      inFlight.delete(fromKey);
      touch(fromKey);
      baseRev.delete(fromKey);
      typedAt.delete(fromKey);
      if (destHasState) {
        delete this.drafts[fromKey];
        delete this.replies[fromKey];
        pending.delete(fromKey);
        return;
      }
      // Same buffer under a new name: same revision.
      if (fromRev !== undefined) baseRev.set(toKey, fromRev);
      if (this.drafts[fromKey] != null) {
        this.drafts[toKey] = this.drafts[fromKey];
        delete this.drafts[fromKey];
      }
      if (this.replies[fromKey] != null) {
        this.replies[toKey] = this.replies[fromKey];
        delete this.replies[fromKey];
      }
      // The server may hold the text under neither name (a flush in flight
      // named the old one), so the moved draft goes again under the new.
      if (pending.has(fromKey) || fromUnconfirmed) {
        pending.delete(fromKey);
        touch(toKey);
        pending.set(toKey, { networkId, target: to });
        // Moved, not retyped.
        if (fromTyped !== undefined) typedAt.set(toKey, fromTyped);
        this.scheduleFlush(networkId, to);
      }
    },
    // Tab close: one POST for every unflushed buffer, since a WS send may be in
    // teardown. Nothing is marked saved: a beacon isn't answered, and a page
    // that was only hidden still holds these buffers.
    flushAllForBeacon() {
      if (!pending.size && !unconfirmed.size) return false;
      const drafts: {
        networkId: number | string;
        target: string;
        body: string;
        reply: { messageId: number; addressed: boolean } | null;
        base?: number;
        age: number;
      }[] = [];
      for (const [k, ref] of [...pending, ...unconfirmed]) {
        // As sendForBuffer: never with a FiSH key in it.
        const body = withoutFishKey(this.drafts[k] || '');
        drafts.push({
          networkId: ref.networkId,
          target: ref.target,
          body,
          reply: replyRef(this.replies[k]),
          ...guardFor(k),
        });
      }
      try {
        // sendBeacon cannot send application/json (no CORS preflight on a
        // beacon), so the JSON goes as text/plain and the server parses it.
        const blob = new Blob([JSON.stringify({ drafts })], { type: 'text/plain;charset=UTF-8' });
        return navigator.sendBeacon('/api/drafts/flush', blob);
      } catch (_) {
        return false;
      }
    },
    // $reset does not reach the module-level maps; useSessionReset calls this.
    resetTimers() {
      for (const id of flushTimers.values()) clearTimeout(id);
      flushTimers.clear();
      pending.clear();
      unconfirmed.clear();
      inFlight.clear();
      baseRev.clear();
      // `version` stays: an ACK still on its way must not match a later draft.
      for (const k of version.keys()) touch(k);
      typedAt.clear();
      composingKey = null;
    },
    // endComposition clears whichever buffer was marked: buffer switch and blur
    // call it too, so a missed compositionend cannot suppress remote updates
    // forever. It also arms the flush deferred meanwhile.
    beginComposition(networkId: number | string, target: string) {
      composingKey = key(networkId, target);
    },
    endComposition() {
      if (composingKey == null) return;
      const k = composingKey;
      composingKey = null;
      const ref = pending.get(k);
      if (ref) this.scheduleFlush(ref.networkId, ref.target);
    },
    scheduleFlush(networkId: number | string, target: string) {
      const k = key(networkId, target);
      this.clearTimer(k);
      // Deferred mid-composition: raw preedit must not be stored as the draft.
      // endComposition re-arms it; `pending` stays set meanwhile.
      if (k === composingKey) return;
      const id = setTimeout(() => {
        flushTimers.delete(k);
        this.sendForBuffer(networkId, target);
      }, FLUSH_DEBOUNCE_MS);
      flushTimers.set(k, id);
    },
    clearTimer(k: string) {
      const id = flushTimers.get(k);
      if (id) {
        clearTimeout(id);
        flushTimers.delete(k);
      }
    },
    sendForBuffer(networkId: number | string, target: string) {
      const k = key(networkId, target);
      this.clearTimer(k);
      // One flush at a time per buffer: the next must carry the revision this
      // one's answer brings, or the server would weigh it by typing time as if
      // another device wrote it. The answer sends what was typed meanwhile.
      if (inFlight.has(k)) return;
      // The copy the server stores never has a FiSH key in it (#1607).
      const body = withoutFishKey(this.drafts[k] || '');
      const reply = replyRef(this.replies[k]);
      const sent = version.get(k) ?? 0;
      const bufferId = idFor(networkId, target);
      const ack = socketSendWithAck(
        body.length > 0 || reply
          ? { type: 'draft-set', networkId, target, bufferId, body, reply, ...guardFor(k) }
          : { type: 'draft-clear', networkId, target, bufferId, ...guardFor(k) },
      );
      // No socket: the buffer stays pending, and goes behind the next snapshot.
      if (!ack) return;
      inFlight.set(k, sent);
      void ack.then((result) => {
        // Dropped or renamed away meanwhile.
        if (inFlight.get(k) !== sent) return;
        inFlight.delete(k);
        const rev = result.ok
          ? revOf((result.data as { rev?: unknown } | undefined)?.rev)
          : undefined;
        if (rev !== undefined) baseRev.set(k, rev);
        if (!pending.has(k)) return;
        if ((version.get(k) ?? 0) !== sent) {
          // This answer is about older text. The change goes now, unless its
          // debounce is running or the socket is gone.
          const gone = !result.ok && result.error === 'disconnected';
          if (!gone && !flushTimers.has(k) && k !== composingKey) {
            this.sendForBuffer(networkId, target);
          }
          return;
        }
        // The socket closed under it: stays pending, as with no socket.
        if (!result.ok && result.error === 'disconnected') return;
        pending.delete(k);
        // Stale: the server's later draft is on its way to replace this one.
        // Otherwise unanswered, or the server kept nothing: stop holding off
        // other devices, but resend after the next snapshot if text or a reply remains.
        const holds = !!this.drafts[k] || !!this.replies[k];
        if (!result.ok && result.error !== 'stale' && holds) {
          unconfirmed.set(k, { networkId, target });
        }
      });
    },
  },
});
