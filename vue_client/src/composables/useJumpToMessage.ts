// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type { Ref } from 'vue';
import { watch, nextTick } from 'vue';
import { useBuffersStore } from '../stores/buffers.js';
import { useToastsStore } from '../stores/toasts.js';

// Setting the same id twice would not re-fire MessageList's pendingScrollId
// watcher, so a repeat bounces through null.
function armScroll(pendingScrollId: Ref<number | null> | undefined, messageId: number): void {
  if (!pendingScrollId) return;
  if (pendingScrollId.value === messageId) {
    pendingScrollId.value = null;
    nextTick(() => {
      // A different jump may have claimed the slot during the tick.
      if (pendingScrollId.value === null) pendingScrollId.value = messageId;
    });
    return;
  }
  pendingScrollId.value = messageId;
}

export interface JumpTarget {
  networkId: number;
  target: string;
  // Null or omitted: open the buffer without scrolling to a message.
  messageId?: number | null;
}

export interface JumpToMessageOptions {
  pendingScrollId?: Ref<number | null>;
  afterActivate?: () => void;
}

// Shared by the desktop and mobile shells; shell-specific work goes in afterActivate.
export function useJumpToMessage({ pendingScrollId, afterActivate }: JumpToMessageOptions = {}): (
  args: JumpTarget,
) => void {
  const buffers = useBuffersStore();
  const toasts = useToastsStore();

  return function jumpToMessage({ networkId, target, messageId }: JumpTarget): void {
    if (typeof target === 'string' && target.startsWith(':server:')) {
      toasts.push({ kind: 'info', title: 'Cannot jump in server buffer', ttlMs: 4000 } as any);
      return;
    }
    // No message: open the conversation, asking the server for one not held.
    if (messageId == null) {
      buffers.openDm(networkId, target);
      if (typeof afterActivate === 'function') afterActivate();
      return;
    }
    // Activating a buffer closed since the push fired would recreate an empty shell.
    if (!buffers.isOpen(networkId, target)) {
      toasts.push({ kind: 'info', title: 'Buffer is closed', ttlMs: 4000 } as any);
      return;
    }
    buffers.activate(networkId, target);
    if (typeof afterActivate === 'function') afterActivate();

    // The target may be cased differently from the stored buffer key (#327).
    const buf = buffers.findByTarget(networkId, target) as any;
    // This visit must not open at the unread marker (chat.open_at_unread).
    if (buf) buf.openedAtUnread = true;
    const hasMessage = buf?.messages?.some((m: any) => m.id === messageId);
    // A row at or below the /clear marker is in memory but filtered at render;
    // detaching suppresses the filter.
    const hiddenByClear =
      typeof buf?.clearedBeforeId === 'number' &&
      buf.clearedBeforeId > 0 &&
      messageId <= buf.clearedBeforeId;
    if (hasMessage) {
      if (hiddenByClear) buffers.detachForJump(networkId, target);
      armScroll(pendingScrollId, messageId);
      return;
    }
    // loadAround detaches synchronously and returns the request token, or null
    // when the socket is closed.
    const token = buffers.loadAround(networkId, target, messageId);
    if (token == null) {
      toasts.push({
        kind: 'warn',
        title: 'Not connected',
        body: "Can't load that message while disconnected.",
        ttlMs: 5000,
      });
      return;
    }
    // Watch the token, not loadingHistory: the older/newer pagers clear
    // loadingHistory with no token guard. Only the matching slice nulls
    // pendingHistoryToken; a newer jump replaces it.
    const stop = watch(
      () => buf?.pendingHistoryToken,
      (pending) => {
        if (pending === token) return;
        stop();
        if (pending != null) return; // superseded by a newer jump
        if (buf?.messages?.some((m: any) => m.id === messageId)) {
          armScroll(pendingScrollId, messageId);
          return;
        }
        // The socket dropped mid-flight, or the slice landed without the row
        // (the message no longer exists server-side).
        toasts.push({
          kind: 'warn',
          title: 'Couldn’t load that message',
          body: 'The connection dropped, or the message is no longer available.',
          ttlMs: 5000,
        });
      },
    );
  };
}
