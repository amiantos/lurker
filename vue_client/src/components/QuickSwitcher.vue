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
          placeholder="jump to channel, DM, network or number…"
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
          <span class="target" :style="row.style" :title="row.alias">{{ row.label }}</span>
          <span
            v-if="row.highlighted > 0"
            class="badge highlight"
            :title="`${row.highlighted} highlight${row.highlighted === 1 ? '' : 's'}`"
            >{{ unreadLabel(row.highlighted) }}</span
          >
          <span v-else-if="row.unread > 0" class="badge">{{ unreadLabel(row.unread) }}</span>
          <span v-if="row.number !== null" class="number" :title="`/go ${row.number}`">{{
            row.number
          }}</span>
        </li>
      </ul>
      <p v-else class="empty">No matches.</p>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch, nextTick } from 'vue';
import { useNetworksStore } from '../stores/networks.js';
import { sameNameLoose } from '../utils/foldName.js';
import { useBackCloses } from '../composables/useBackCloses.js';
import { unreadLabel } from '../utils/unreadLabel.js';
import { useBuffersStore } from '../stores/buffers.js';
import { usePinsStore } from '../stores/pins.js';
import { useBufferNumbersStore } from '../stores/bufferNumbers.js';
import { parseBufferNumber } from '../../../shared/bufferNumbers.js';
import { sidebarSectionOrder } from '../utils/sidebarSections.js';
import { useRecentBuffersStore } from '../stores/recentBuffers.js';
import { useNickColors } from '../composables/useNickColors.js';
import { flattenBufferOrder, bufferSortKey } from '../utils/bufferOrder.js';
import { matchSwitcherRows, smartSortRows } from '../utils/switcherSort.js';
import { isChannelTarget } from '../../../shared/channels.js';
import { channelNameIn } from '../composables/useDisplayNames.js';
import { VIRTUAL_BUFFERS } from '../lib/virtualBuffers.js';
import { isImeKey, useImeSafeInput } from '../composables/useImeSafeInput.js';
import { XIcon } from '@lucide/vue';

interface Row {
  // null for the app-scoped system buffer, which has no network.
  networkId: string | number | null;
  target: string;
  networkName: string;
  label: string;
  alias?: string;
  unread: number;
  highlighted: number;
  // The buffer's `/number` (#1734), null without one.
  number: number | null;
  style: { color: string } | null;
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
const numbers = useBufferNumbersStore();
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
  if (sameNameLoose(networkId, networks.states[networkId]?.nick, target)) return null;
  const c = nicks.color(target, networkId);
  return c ? { color: c } : null;
}

const allRows = computed<Row[]>(() => {
  // Favorites sit in their sidebar section, not under their network, so
  // nothing is listed twice.
  const order = flattenBufferOrder({
    networks: networks.networks,
    buffers,
    pins,
    favorites: sidebarSectionOrder(),
  });
  // Virtual buffers have no network, so they are not in the sidebar order.
  const virtualRows = Object.values(VIRTUAL_BUFFERS).map((v): Row => ({
    networkId: null,
    target: v.key,
    networkName: v.label,
    label: v.switcherLabel,
    unread: buffers.byKey(v.key)?.unread || 0,
    highlighted: buffers.byKey(v.key)?.highlighted || 0,
    number: numbers.numberOf(buffers.byKey(v.key)?.id),
    style: null,
    key: v.key,
    pinned: false,
    sortKey: bufferSortKey(v.key),
  }));
  const networkRows = order.map((entry): Row => {
    const net = netById(entry.networkId);
    const buf = buffers.byKey(entry.key);
    const isServer = isServerTarget(entry.target as string);
    const ownName = channelNameIn(entry.networkId, entry.target as string);
    return {
      networkId: entry.networkId,
      target: entry.target,
      networkName: net?.name || `net:${entry.networkId}`,
      label: isServer ? '[server]' : (ownName ?? entry.target),
      ...(ownName ? { alias: entry.target as string } : {}),
      unread: buf?.unread || 0,
      highlighted: buf?.highlighted || 0,
      number: numbers.numberOf(buf?.id),
      style: dmStyle(entry.networkId, entry.target),
      key: entry.key,
      pinned: pins.isPinned(buf?.id),
      sortKey: bufferSortKey(entry.target as string),
    };
  });
  return [...virtualRows, ...networkRows];
});

const rows = computed<Row[]>(() => {
  const q = normalizedQuery.value;
  // With no query the active buffer is dropped, so the previous buffer is row 0
  // and Cmd+K then Enter toggles back. Highlighted buffers go above it (#1734):
  // Cmd+K then Enter walks them first. A query keeps the active buffer
  // matchable by name.
  // Each match group is sorted on its own, after filtering (#393, #1465).
  const ranks = recent.keys;
  const sort = (list: Row[]) =>
    smartSortRows(list, {
      recencyRank: (key) => {
        const i = ranks.indexOf(key);
        return i === -1 ? Infinity : i;
      },
    });
  if (!q) return sort(allRows.value.filter((r) => r.key !== networks.activeKey));
  const { byName, byNetwork } = matchSwitcherRows(allRows.value, q);
  // The active buffer is dropped from network matches: as the most recent it
  // would lead the group, and the current network then Enter would go nowhere.
  const others = byNetwork.filter((r) => r.key !== networks.activeKey);
  const matches = [...sort(byName), ...sort(others)];
  // A number typed alone leads with the buffer that has it (#1734), ahead of
  // names that happen to hold the digits.
  const asked = parseBufferNumber(q);
  const numbered = asked === null ? undefined : allRows.value.find((r) => r.number === asked);
  return numbered ? [numbered, ...matches.filter((r) => r.key !== numbered.key)] : matches;
});

// Only a new query resets the selection. Any other rebuild of the list keeps a
// moved highlight on its row and an untouched one on the top row. The query is
// compared normalized, so a trailing space or a change of case is not a new one.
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
  // No scroll: the user may have wheeled away from the highlight, and a
  // message arriving elsewhere must not pull the list back.
  const key = prev[selected.value]?.key;
  const at = key === undefined ? -1 : next.findIndex((r) => r.key === key);
  selected.value = at !== -1 ? at : Math.max(0, Math.min(selected.value, next.length - 1));
});

function pick(row: Row) {
  buffers.activate(row.networkId, row.target);
  emit('close');
}

// Mouse events also fire when the list paints or scrolls under a stationary
// cursor, which would clobber the keyboard selection. Those carry unchanged
// clientX/clientY, so only a change in coordinates selects.
const lastPointer = ref<{ x: number; y: number } | null>(null);
function onPointerMove(e: MouseEvent, i: number) {
  // lastPointer updates whatever the row, so a later synthetic event at the
  // cursor's position still reads as no movement.
  const last = lastPointer.value;
  if (last && last.x === e.clientX && last.y === e.clientY) return;
  lastPointer.value = { x: e.clientX, y: e.clientY };
  // The first event cannot be told from a synthetic one under a parked cursor.
  if (!last) return;
  if (selected.value === i) return;
  selected.value = i;
  userMoved.value = true;
}

function onKeydown(e: KeyboardEvent) {
  // During a composition arrows, Enter and Escape belong to the IME.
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
  /* Same floating-surface chrome as ContextMenu. No WordBackdrop: the app
     stays visible behind. */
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
.row .badge.highlight {
  color: var(--buffer-highlight);
}
.row .number {
  color: var(--fg-muted);
}

.empty {
  text-align: center;
  color: var(--fg-muted);
  font-style: italic;
  padding: var(--space-9);
}
</style>
