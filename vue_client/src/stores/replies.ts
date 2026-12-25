// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';
import { useDraftStore } from './drafts.js';

// IRCv3 replies (#993): the reply being composed, per buffer. The drafts store
// holds it and syncs it with the text; this store is the interface to it.

export interface PendingReply {
  // The stored line being answered; `replyTo` on the wire.
  messageId: number;
  nick: string;
  type: string;
  text: string;
  // A reply to your own line (#997).
  self?: boolean;
  // The Reply action put `nick: ` into the draft; only then does cancelling remove it.
  addressed?: boolean;
}

// Keyed by buffer key (networks.activeKey's form).
export const useRepliesStore = defineStore('replies', {
  getters: {
    forKey:
      () =>
      (key: string | null | undefined): PendingReply | null =>
        useDraftStore().replyForKey(key),
  },
  actions: {
    start(key: string, reply: PendingReply) {
      // A second Reply to the same author keeps `addressed`. Stored as a copy so
      // markAddressed never mutates the caller's object.
      const prev = this.forKey(key);
      const addressed = !!reply.addressed || (!!prev?.addressed && prev.nick === reply.nick);
      useDraftStore().setReplyForKey(key, { ...reply, addressed });
    },
    // Restores a reply as it was, or none: up-arrow recall and the walk back down.
    set(key: string, reply: PendingReply | null) {
      useDraftStore().setReplyForKey(key, reply ? { ...reply } : null);
    },
    markAddressed(key: string, nick: string) {
      const reply = this.forKey(key);
      if (reply && reply.nick === nick) {
        useDraftStore().setReplyForKey(key, { ...reply, addressed: true });
      }
    },
    cancel(key: string | null | undefined) {
      if (key) useDraftStore().setReplyForKey(key, null);
    },
  },
});
