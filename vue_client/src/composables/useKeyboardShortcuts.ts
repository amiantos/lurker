// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { onBeforeUnmount, onMounted, watch } from 'vue';
import { useNetworksStore } from '../stores/networks.js';
import { idFor, useBuffersStore } from '../stores/buffers.js';
import { usePinsStore } from '../stores/pins.js';
import { useIgnoresStore } from '../stores/ignores.js';
import { useCategoriesStore } from '../stores/categories.js';
import { sidebarSectionOrder } from '../utils/sidebarSections.js';
import { useNavHistoryStore } from '../stores/navHistory.js';
import { useRecentBuffersStore } from '../stores/recentBuffers.js';
import { useSettingsStore } from '../stores/settings.js';
import { socketSend } from './useSocket.js';
import {
  categoryIdOfGroup,
  FAVORITES_GROUP_ID,
  flattenBufferOrder,
  flattenUnreadOrder,
  FRIENDS_GROUP_ID,
} from '../utils/bufferOrder.js';
import { hidesMutedRow } from '../utils/mutedRows.js';
import { listedWhenFolded } from '../utils/networkFold.js';

export interface KeyboardShortcutsOptions {
  onOpenSwitcher?: () => void;
  onOpenHelp?: () => void;
  onOpenSearch?: () => void;
  onTypeAhead?: () => void;
  onScrollMessages?: (direction: number) => void;
}

function markAllRead(): void {
  socketSend({ type: 'mark-all-read' });
}

function isCmd(e: KeyboardEvent): boolean {
  return e.metaKey || e.ctrlKey;
}

// Keyboard nav skips the per-network server consoles (`:server:<id>`).
function isNavTarget(entry: { key: string; target: string }): boolean {
  return !entry.target.startsWith(':server:');
}

// Bound on window so shortcuts fire from the message input too.
// onTypeAhead fires on a printable key pressed outside any text field.
export function useKeyboardShortcuts({
  onOpenSwitcher,
  onOpenHelp,
  onOpenSearch,
  onTypeAhead,
  onScrollMessages,
}: KeyboardShortcutsOptions = {}): void {
  const networks = useNetworksStore();
  const buffers = useBuffersStore();
  const pins = usePinsStore();
  const ignores = useIgnoresStore();
  const categories = useCategoriesStore();
  const navHistory = useNavHistoryStore();
  const recentBuffers = useRecentBuffersStore();
  const settings = useSettingsStore();

  // activeKey is where every navigation path converges (#309, #393).
  // flush: 'sync' keeps navHistory's re-entrancy guard exact: the echo from its
  // own back()/forward() must fire before the guard clears.
  watch(
    () => networks.activeKey,
    (key) => {
      if (key != null) {
        navHistory.record(key);
        recentBuffers.record(key);
      }
    },
    { flush: 'sync' },
  );
  if (networks.activeKey != null) {
    navHistory.record(networks.activeKey);
    recentBuffers.record(networks.activeKey);
  }

  function order() {
    return flattenBufferOrder({
      networks: networks.networks,
      buffers,
      pins,
      // Section buffers are left out of their network group: nav visits them once.
      favorites: sidebarSectionOrder(),
    });
  }

  function unreadOrder() {
    return flattenUnreadOrder({
      networks: networks.networks,
      buffers,
      pins,
      favorites: sidebarSectionOrder(),
    });
  }

  function activateEntry(entry: { networkId: string | number; target: string; key: string }): void {
    buffers.activate(entry.networkId, entry.target);
  }

  // Rows the sidebar is not listing are skipped: a muted row under "Hide Muted
  // Channels", a quiet row of a folded network (#1533). Only while the list is
  // on screen.
  function isHiddenRow(entry: {
    networkId: string | number;
    target: string;
    key: string;
    groupId: string | number;
  }): boolean {
    if (!settings.effective('look.layout.show_channel_list')) return false;
    const networkId = Number(entry.networkId);
    // A category folds as a network does (#1531).
    const categoryId = categoryIdOfGroup(entry.groupId);
    const folded =
      categoryId != null
        ? !!categories.byId(categoryId)?.collapsed
        : entry.groupId === FRIENDS_GROUP_ID
          ? categories.sectionCollapsed.friends
          : entry.groupId === FAVORITES_GROUP_ID
            ? categories.sectionCollapsed.favorites
            : networks.isFolded(networkId) && entry.groupId === entry.networkId;
    const hideMuted = !!networks.networkById(networkId)?.hide_muted;
    if (!folded && !hideMuted) return false;
    const muted = ignores.bufferMutesUnread(entry.networkId, entry.target);
    const buf = buffers.byKey(entry.key);
    const highlighted = buf?.highlighted ?? 0;
    const active = entry.key === networks.activeKey;
    if (
      folded &&
      !listedWhenFolded({ highlighted, unread: (buf?.unread ?? 0) > 0 && !muted, active })
    ) {
      return true;
    }
    return hidesMutedRow({
      hideMuted,
      muted,
      highlighted,
      active,
      // Under FRIENDS / FAVORITES (a section group, not its network), or pinned.
      kept:
        entry.groupId !== entry.networkId || pins.isPinned(idFor(entry.networkId, entry.target)),
    });
  }

  function step(delta: number, scope: 'all' | 'unread'): void {
    // Indexed against the full list, server consoles included, so stepping off
    // a console continues from its place in sidebar order.
    const list = scope === 'unread' ? unreadOrder() : order();
    const lands = (e: (typeof list)[number]) => isNavTarget(e) && !isHiddenRow(e);
    if (!list.some(lands)) return;
    const activeKey = networks.activeKey;
    let idx = list.findIndex((e) => e.key === activeKey);
    if (idx === -1) {
      // The active buffer is not in the list: start just outside it so the first
      // step lands on the first or last entry.
      idx = delta > 0 ? -1 : list.length;
    }
    for (let i = 0; i < list.length; i++) {
      idx = (idx + delta + list.length) % list.length;
      if (lands(list[idx])) {
        activateEntry(list[idx]);
        return;
      }
    }
  }

  function onKeydown(e: KeyboardEvent): void {
    if (isCmd(e) && !e.shiftKey && !e.altKey && (e.key === 'k' || e.key === 'K')) {
      e.preventDefault();
      onOpenSwitcher?.();
      return;
    }
    // Plain Cmd/Ctrl + F is left to the browser's find-in-page (#1310).
    if (isCmd(e) && e.shiftKey && !e.altKey && (e.key === 'f' || e.key === 'F')) {
      e.preventDefault();
      onOpenSearch?.();
      return;
    }
    // '?' is accepted too, in case a layout reports it for Cmd/Ctrl + /.
    if (isCmd(e) && !e.altKey && (e.key === '/' || e.key === '?')) {
      e.preventDefault();
      onOpenHelp?.();
      return;
    }
    // Scrolls the message list even from the message input, where a textarea
    // would only move the caret. Modal text fields keep the default.
    if ((e.key === 'PageUp' || e.key === 'PageDown') && !isCmd(e) && !e.altKey && !e.shiftKey) {
      if ((e.target as Element)?.closest?.('.modal')) return;
      e.preventDefault();
      onScrollMessages?.(e.key === 'PageUp' ? -1 : 1);
      return;
    }
    if (e.key === 'Escape' && e.shiftKey && !isCmd(e) && !e.altKey) {
      e.preventDefault();
      markAllRead();
      return;
    }
    // Cmd/Ctrl + Alt + Arrow is left to the browser (tab switching).
    if (e.altKey && !isCmd(e) && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      const delta = e.key === 'ArrowDown' ? 1 : -1;
      const scope = e.shiftKey ? 'unread' : 'all';
      // MessageInput's history handler ignores arrows while Alt is held.
      e.preventDefault();
      step(delta, scope);
      return;
    }
    // Back/forward (#309). preventDefault also stops the browser's own history
    // navigation, which would leave the app.
    if (isCmd(e) && !e.altKey && !e.shiftKey && (e.key === '[' || e.key === ']')) {
      e.preventDefault();
      if (e.key === '[') navHistory.back();
      else navHistory.forward();
      return;
    }
    // Type-ahead: no preventDefault, so the character still types once the
    // consumer moves focus into the message input.
    if (!isCmd(e) && !e.altKey && e.key.length === 1) {
      if ((e.target as Element)?.closest?.('input, textarea, [contenteditable=true]')) return;
      onTypeAhead?.();
    }
  }

  onMounted(() => {
    window.addEventListener('keydown', onKeydown);
  });
  onBeforeUnmount(() => {
    window.removeEventListener('keydown', onKeydown);
  });
}
