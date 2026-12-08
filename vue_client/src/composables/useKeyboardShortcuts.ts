// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { onBeforeUnmount, onMounted, watch } from 'vue';
import { useNetworksStore } from '../stores/networks.js';
import { useBuffersStore } from '../stores/buffers.js';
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

// Entries keyboard nav can land on: real channels and DMs. The per-network
// server consoles (`:server:<id>`) are walked past, not landed on — you reach
// those by clicking.
function isNavTarget(entry: { key: string; target: string }): boolean {
  return !entry.target.startsWith(':server:');
}

// IRCCloud-style global shortcuts. Wired at the document level so they fire
// even when focus is in the message input — preventDefault stops them from
// also producing input-side effects (cursor by paragraph on Mac, etc.).
//
// Pass callbacks for the UI-driven shortcuts; the navigation/mark-read paths
// are self-contained. onTypeAhead fires when the user starts typing a
// printable character while focus is somewhere non-text — the consumer
// decides whether to redirect focus into the message input.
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

  // Feed the back/forward history (#309) and the quick switcher's MRU recency
  // list (#393) from one seam. networks.activeKey is the single place every
  // navigation path converges (sidebar click, quick switcher, slash commands,
  // deep links), so recording there captures them all.
  // `flush: 'sync'` keeps navHistory's re-entrancy guard exact — the echo from
  // its own back()/forward() fires the instant activeKey mutates, before the
  // guard clears (recentBuffers has no such guard: a back/forward hop is a
  // genuine recent visit and should move to the front). Seed the current buffer
  // so the first Cmd+[ has somewhere to return from and the switcher opens with
  // recency already meaningful.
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
      // The FRIENDS/FAVORITES sections as the sidebar shows them, with those
      // buffers excluded from their real network group so nav doesn't visit
      // them twice.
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

  // A row the sidebar is not listing is walked past too: stepping into it
  // would pop it into the list for one keypress. That is a muted row under
  // the network's "Hide Muted Channels", and a quiet row of a folded network
  // (#1533). The quick switcher still reaches both. Only while the list is on
  // screen: with it put away there is nothing to pop into, and no chevron to
  // open a network with.
  function isHiddenRow(entry: {
    networkId: string | number;
    target: string;
    key: string;
    groupId: string | number;
  }): boolean {
    if (!settings.effective('look.layout.show_channel_list')) return false;
    const networkId = Number(entry.networkId);
    // A row is folded away with its network, or with the category it is filed
    // in (#1531), which folds as a network does.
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
      kept: entry.groupId !== entry.networkId || pins.isPinned(entry.networkId, entry.target),
    });
  }

  function step(delta: number, scope: 'all' | 'unread'): void {
    // Both Alt+Arrow (all buffers) and Shift+Alt+Arrow (unread only) walk the
    // full sidebar order across every network — neither is scoped to the
    // current network. We index against the *full* list (server consoles
    // included) so stepping off one of those skip-only entries flows within its
    // own section in sidebar order rather than jumping to the top of the list;
    // isNavTarget then walks past them to a real buffer.
    const list = scope === 'unread' ? unreadOrder() : order();
    const lands = (e: (typeof list)[number]) => isNavTarget(e) && !isHiddenRow(e);
    if (!list.some(lands)) return;
    const activeKey = networks.activeKey;
    let idx = list.findIndex((e) => e.key === activeKey);
    if (idx === -1) {
      // Active buffer isn't in the list (e.g. unread nav when the current
      // buffer has no unread). Start just outside it so the first step lands on
      // the first/last entry, matching the requested direction.
      idx = delta > 0 ? -1 : list.length;
    }
    // Advance to the next landable buffer in the requested direction, skipping
    // server consoles and rows the sidebar is not listing (isHiddenRow), and
    // wrapping around.
    for (let i = 0; i < list.length; i++) {
      idx = (idx + delta + list.length) % list.length;
      if (lands(list[idx])) {
        activateEntry(list[idx]);
        return;
      }
    }
  }

  function onKeydown(e: KeyboardEvent): void {
    // Cmd/Ctrl + K — quick switcher
    if (isCmd(e) && !e.shiftKey && !e.altKey && (e.key === 'k' || e.key === 'K')) {
      e.preventDefault();
      onOpenSwitcher?.();
      return;
    }
    // Cmd/Ctrl + Shift + F — message search. Plain Cmd/Ctrl + F is left to
    // the browser's find-in-page (#1310).
    if (isCmd(e) && e.shiftKey && !e.altKey && (e.key === 'f' || e.key === 'F')) {
      e.preventDefault();
      onOpenSearch?.();
      return;
    }
    // Cmd/Ctrl + / — help (browser doesn't shift to '?' for this combo on
    // most layouts, but accept '?' too in case a layout maps it that way)
    if (isCmd(e) && !e.altKey && (e.key === '/' || e.key === '?')) {
      e.preventDefault();
      onOpenHelp?.();
      return;
    }
    // PageUp / PageDown — scroll the message list a viewport at a time, even
    // when focus is in the message input (textareas otherwise eat the keys to
    // move the caret to the top/bottom of the field, which is identical to
    // Home/End for a single-line input and useless to the user). Skip when a
    // modal text field has focus so PgUp/PgDn in QuickSwitcher, Search, etc.
    // still does the normal caret thing.
    if ((e.key === 'PageUp' || e.key === 'PageDown') && !isCmd(e) && !e.altKey && !e.shiftKey) {
      if ((e.target as Element)?.closest?.('.modal')) return;
      e.preventDefault();
      onScrollMessages?.(e.key === 'PageUp' ? -1 : 1);
      return;
    }
    // Shift + Esc — mark all channels read
    if (e.key === 'Escape' && e.shiftKey && !isCmd(e) && !e.altKey) {
      e.preventDefault();
      markAllRead();
      return;
    }
    // Alt + arrows — channel navigation. Cmd/Ctrl must NOT be held so we
    // don't collide with browser shortcuts (Cmd+Alt+Arrow tab switching, etc.)
    if (e.altKey && !isCmd(e) && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      const delta = e.key === 'ArrowDown' ? 1 : -1;
      const scope = e.shiftKey ? 'unread' : 'all';
      // MessageInput's keydown handler also listens for ArrowUp/ArrowDown
      // (input history) but explicitly ignores them when Alt is held, so
      // these buffer-nav combos don't double-trigger.
      e.preventDefault();
      step(delta, scope);
      return;
    }
    // Cmd/Ctrl + [ / ] — back/forward through recently-visited buffers (#309).
    // Slack's history shortcut. Chosen over Cmd/Alt+Arrow because both of those
    // collide with text-cursor movement (line ends / word jumps) when focus is
    // in the message input. preventDefault also suppresses the browser's own
    // Cmd+[ / Cmd+] history navigation, which would otherwise leave the app.
    if (isCmd(e) && !e.altKey && !e.shiftKey && (e.key === '[' || e.key === ']')) {
      e.preventDefault();
      if (e.key === '[') navHistory.back();
      else navHistory.forward();
      return;
    }
    // Type-ahead: a bare printable character pressed while focus is on some
    // non-text element (a button, the body, the buffer list…) should land in
    // the message input. We only detect-and-delegate here — no preventDefault,
    // so once the consumer moves focus the character still types — and we skip
    // when focus is already in a text field (the input itself, the
    // switcher/search boxes, NickPicker filtering, etc.).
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
