<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<template>
  <div class="modal" @click.self="$emit('close')">
    <div class="card" tabindex="-1">
      <header class="head">
        <input
          ref="inputEl"
          :value="query"
          @input="onQueryInput"
          class="filter"
          type="text"
          placeholder="jump to channel, DM or network…"
          autocomplete="off"
          spellcheck="false"
          @keydown="onKeydown"
        />
        <button class="link" @click="$emit('close')" title="close">
          <XIcon />
        </button>
      </header>
      <ul v-if="rows.length" ref="listEl" class="list">
        <li
          v-for="(row, i) in rows"
          :key="row.key"
          :class="{ row: true, active: i === selected }"
          @click="pick(row)"
          @mousemove="onPointerMove($event, i)"
        >
          <span class="net">{{ row.networkName }}</span>
          <span class="sep">/</span>
          <span class="target" :style="row.style">{{ row.label }}</span>
          <span v-if="row.unread > 0" class="badge">{{ unreadLabel(row.unread) }}</span>
        </li>
      </ul>
      <p v-else class="empty">No matches.</p>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch, nextTick } from 'vue';
import { useNetworksStore } from '../stores/networks.js';
import { useBackCloses } from '../composables/useBackCloses.js';
import { unreadLabel } from '../utils/unreadLabel.js';
import { useBuffersStore } from '../stores/buffers.js';
import { usePinsStore } from '../stores/pins.js';
import { sidebarSectionOrder } from '../utils/sidebarSections.js';
import { useRecentBuffersStore } from '../stores/recentBuffers.js';
import { useNickColors } from '../composables/useNickColors.js';
import { flattenBufferOrder, bufferSortKey } from '../utils/bufferOrder.js';
import { matchSwitcherRows, smartSortRows } from '../utils/switcherSort.js';
import { isChannelTarget } from '../../../shared/channels.js';
import { VIRTUAL_BUFFERS, isVirtualKey } from '../lib/virtualBuffers.js';
import { isImeKey, useImeSafeInput } from '../composables/useImeSafeInput.js';
import { XIcon } from '@lucide/vue';

interface Row {
  // null for the app-scoped system buffer, which has no network.
  networkId: string | number | null;
  target: string;
  networkName: string;
  label: string;
  unread: number;
  style: { color: string } | null;
  // Smart-sort inputs (#393): identity/recency key, pin state, and the
  // alphabetical tie-break key. Carried on the row so the template's :key and
  // the sort share one source.
  key: string;
  pinned: boolean;
  sortKey: string;
}

const emit = defineEmits<{
  close: [];
}>();
useBackCloses(() => emit('close'));

const networks = useNetworksStore();
const buffers = useBuffersStore();
const pins = usePinsStore();
const recent = useRecentBuffersStore();
const nicks = useNickColors();

const query = ref('');
const onQueryInput = useImeSafeInput(query);
const selected = ref(0);
const inputEl = ref<HTMLInputElement | null>(null);
const listEl = ref<HTMLUListElement | null>(null);

function isServerTarget(t: string) {
  return t.startsWith(':server:');
}
function isDmTarget(t: string) {
  return !isServerTarget(t) && !isChannelTarget(t);
}

function netById(id: string | number) {
  return networks.networks.find((n) => n.id === id);
}

function dmStyle(networkId: string | number, target: string): { color: string } | null {
  if (!isDmTarget(target)) return null;
  const selfNick = networks.states[networkId]?.nick;
  if (selfNick && target.toLowerCase() === selfNick.toLowerCase()) return null;
  const c = nicks.color(target, networkId);
  return c ? { color: c } : null;
}

const allRows = computed<Row[]>(() => {
  // Match the sidebar surface: favorites in their FRIENDS/FAVORITES section
  // positions, excluded from their real network so nothing is listed twice.
  const order = flattenBufferOrder({
    networks: networks.networks,
    buffers,
    pins,
    favorites: sidebarSectionOrder(),
  });
  // Virtual buffers (the system buffer) have no network, so they aren't in the
  // sidebar order: their rows are built from the registry, named for the app
  // where a network's name would be. Where they land is the sort's business.
  const virtualRows = Object.values(VIRTUAL_BUFFERS).map((v): Row => ({
    networkId: null,
    target: v.key,
    networkName: v.label,
    label: v.switcherLabel,
    unread: buffers.byKey(v.key)?.unread || 0,
    style: null,
    key: v.key,
    pinned: false,
    sortKey: bufferSortKey(v.key),
  }));
  const networkRows = order.map((entry): Row => {
    const net = netById(entry.networkId);
    const buf = buffers.byKey(entry.key);
    const isServer = isServerTarget(entry.target as string);
    return {
      networkId: entry.networkId,
      target: entry.target,
      networkName: net?.name || `net:${entry.networkId}`,
      label: isServer ? '[server]' : entry.target,
      unread: buf?.unread || 0,
      style: dmStyle(entry.networkId, entry.target),
      key: entry.key,
      pinned: pins.isPinned(entry.networkId, entry.target),
      sortKey: bufferSortKey(entry.target as string),
    };
  });
  return [...virtualRows, ...networkRows];
});

const rows = computed<Row[]>(() => {
  const q = normalizedQuery.value;
  // No query: this is the alt-tab view, so drop the buffer you're already in —
  // switching to where you already are is a no-op, and dropping it puts your
  // *previous* buffer at row 0 (and pre-selected), making Cmd+K→Enter a clean
  // back toggle. With a query it's a search: keep everything matchable, since
  // you may well be looking for the current buffer by name.
  // A query matches on the channel/DM name or the network name, word by word
  // (#1465) — see matchSwitcherRows for why name matches lead.
  // Tiered smart sort applied AFTER filtering (#393), to each group on its own:
  // recent → pinned → unread → alphabetical, so recency/favourites survive a
  // search instead of collapsing to plain alphabetical. Reads recent.keys so
  // this recomputes as the MRU moves.
  const ranks = recent.keys;
  const sort = (list: Row[]) =>
    smartSortRows(list, {
      recencyRank: (key) => {
        // A virtual buffer is never a recent one here (#1634): the system
        // buffer is where a page load starts, so it would otherwise lead the
        // list, above the pinned and unread rows, after the first click away.
        if (isVirtualKey(key)) return Infinity;
        const i = ranks.indexOf(key);
        return i === -1 ? Infinity : i;
      },
    });
  if (!q) return sort(allRows.value.filter((r) => r.key !== networks.activeKey));
  const { byName, byNetwork } = matchSwitcherRows(allRows.value, q);
  // The buffer you're in stays findable by its own name, but a network word
  // isn't a search for it: as the most recent buffer it would lead the network
  // group, and typing your current network then Enter would go nowhere.
  const others = byNetwork.filter((r) => r.key !== networks.activeKey);
  return [...sort(byName), ...sort(others)];
});

// A new query starts over at the top row. Anything else that rebuilds the list
// (an unread count moving, a buffer opening or closing) is not the user asking
// for a different selection: a highlight they moved stays on the row it was on,
// and one they never touched stays the top row, so Cmd+K→Enter keeps meaning
// "first result". Compared as the list sees the query, so a trailing space or a
// change of case is not a new query.
const userMoved = ref(false);
const normalizedQuery = computed(() => query.value.trim().toLowerCase());
watch([normalizedQuery, rows], ([q, next], [prevQ, prev]) => {
  if (q !== prevQ) {
    userMoved.value = false;
    selected.value = 0;
    scrollSelectedIntoView();
    return;
  }
  if (!userMoved.value) {
    selected.value = 0;
    return;
  }
  // No scroll here: the user may have wheeled away from the highlight to
  // browse, and a message arriving elsewhere must not yank the list back.
  const key = prev[selected.value]?.key;
  const at = key === undefined ? -1 : next.findIndex((r) => r.key === key);
  selected.value = at !== -1 ? at : Math.max(0, Math.min(selected.value, next.length - 1));
});

function pick(row: Row) {
  buffers.activate(row.networkId, row.target);
  emit('close');
}

// Hover-to-select, but only on a *real* pointer move. `mouseenter`/hover also
// fires when the list paints under a stationary cursor (on open) or scrolls
// under it (arrow-key nav scrollIntoView), which would otherwise clobber the
// keyboard selection — the classic sticky-hover trap. Gating on an actual
// change in pointer coordinates ignores both: those synthetic events carry the
// same clientX/clientY, since the mouse didn't move.
const lastPointer = ref<{ x: number; y: number } | null>(null);
function onPointerMove(e: MouseEvent, i: number) {
  // Coordinate gate first (and update lastPointer regardless of the row) so a
  // later synthetic event at the cursor's true position is still recognised as
  // "no movement" — even when the pointer just slid within the current row.
  const last = lastPointer.value;
  if (last && last.x === e.clientX && last.y === e.clientY) return;
  lastPointer.value = { x: e.clientX, y: e.clientY };
  // The first event has nothing to compare against, so it can't be told from a
  // synthetic one under a parked cursor: it only records where the pointer is.
  if (!last) return;
  // Only a change of hovered row is worth acting on; skip moves within the
  // already-selected row.
  if (selected.value === i) return;
  selected.value = i;
  userMoved.value = true;
}

function onKeydown(e: KeyboardEvent) {
  // While a composition is live every key belongs to the IME: arrows and Enter
  // drive its candidate window, Escape cancels its preedit. One gate for the
  // whole handler, as in the composer (MessageInput's onKeydown).
  if (isImeKey(e)) return;
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    if (rows.value.length === 0) return;
    selected.value = (selected.value + 1) % rows.value.length;
    userMoved.value = true;
    scrollSelectedIntoView();
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    if (rows.value.length === 0) return;
    selected.value = (selected.value - 1 + rows.value.length) % rows.value.length;
    userMoved.value = true;
    scrollSelectedIntoView();
  } else if (e.key === 'Enter') {
    e.preventDefault();
    const row = rows.value[selected.value];
    if (row) pick(row);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    emit('close');
  }
}

function scrollSelectedIntoView() {
  nextTick(() => {
    const el = listEl.value;
    if (!el) return;
    const child = el.children[selected.value];
    child?.scrollIntoView({ block: 'nearest' });
  });
}

onMounted(() => {
  // Row 0 is the right default: the default (no-query) view excludes the active
  // buffer, so the most-recent remaining entry — your previous buffer — sits at
  // the top, making Cmd+K→Enter a back toggle. selected starts at 0 and the
  // query watcher returns it there on each new query; just take focus here.
  setTimeout(() => inputEl.value?.focus(), 0);
});
</script>

<style scoped>
.modal {
  position: fixed;
  inset: 0;
  background: var(--scrim);
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding-top: 12vh;
  z-index: var(--z-modal);
}
.card {
  /* "A big context menu" — same floating-surface chrome as ContextMenu and the
     dialog cards (subtle --border, hair of radius, shared shadow), over the
     --scrim backdrop above (no WordBackdrop: a fast switcher should keep the
     app visible behind it). */
  background: var(--popup-bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  box-shadow: var(--shadow-popover);
  width: min(560px, 92vw);
  max-height: 70vh;
  display: flex;
  flex-direction: column;
  outline: none;
}
.head {
  display: flex;
  align-items: center;
  gap: var(--space-4);
  padding: var(--space-4) var(--space-6);
  border-bottom: 1px solid var(--border);
}
.filter {
  flex: 1;
  min-width: 0;
  background: var(--bg);
  color: var(--fg);
  border: 1px solid var(--border);
  padding: var(--space-2) var(--space-4);
  font: inherit;
}
.filter:focus {
  outline: none;
  border-color: var(--accent);
}
.link {
  background: none;
  border: none;
  color: var(--fg-muted);
  cursor: pointer;
  font: inherit;
  padding: 0 var(--space-2);
}
.link:hover {
  color: var(--fg);
}

.list {
  list-style: none;
  margin: 0;
  padding: 0;
  overflow-y: auto;
  flex: 1;
  min-height: 0;
}
.row {
  display: flex;
  align-items: baseline;
  gap: var(--space-3);
  padding: var(--space-2) var(--space-6);
  cursor: pointer;
}
.row.active {
  background: var(--bg-soft);
}
.row .net {
  color: var(--accent);
}
.row .sep {
  color: var(--border);
}
.row .target {
  flex: 1;
  color: var(--fg);
}
.row .badge {
  color: var(--accent);
}

.empty {
  text-align: center;
  color: var(--fg-muted);
  font-style: italic;
  padding: var(--space-9);
}
</style>
