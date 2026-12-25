// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type { Ref } from 'vue';
import { ref } from 'vue';

// Direction to the unread divider while it is off screen and unseen this
// visit; null when there is nothing to jump to.
export type UnreadAnchor = 'up' | 'down' | null;

// Shares MessageList's scroll position with the StatusBar.
const stuckToBottom = ref(true);
const newBelow = ref(0);
const scrollToBottomToken = ref(0);
const unreadAnchor = ref<UnreadAnchor>(null);
const scrollToUnreadToken = ref(0);

export interface ScrollState {
  stuckToBottom: Ref<boolean>;
  newBelow: Ref<number>;
  scrollToBottomToken: Ref<number>;
  unreadAnchor: Ref<UnreadAnchor>;
  scrollToUnreadToken: Ref<number>;
}

export function useScrollState(): ScrollState {
  return { stuckToBottom, newBelow, scrollToBottomToken, unreadAnchor, scrollToUnreadToken };
}

export function setStuckToBottom(v: boolean): void {
  stuckToBottom.value = !!v;
  if (v) newBelow.value = 0;
}

export function bumpNewBelow(): void {
  if (!stuckToBottom.value) newBelow.value += 1;
}

export function resetScrollState(): void {
  stuckToBottom.value = true;
  newBelow.value = 0;
  unreadAnchor.value = null;
}

export function requestScrollToBottom(): void {
  scrollToBottomToken.value += 1;
}

export function setUnreadAnchor(dir: UnreadAnchor): void {
  unreadAnchor.value = dir;
}

export function requestScrollToUnread(): void {
  scrollToUnreadToken.value += 1;
}
