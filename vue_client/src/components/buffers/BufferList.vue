<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<template>
  <div class="buffer-list-frame">
    <!-- System buffer (#355): a fixed header; the list scrolls beneath it. -->
    <div class="net system-net">
      <div
        class="net-head"
        :class="{ active: isSystemActive }"
        title="Open Lurker system buffer"
        @click="selectSystem"
      >
        <span
          class="indicator"
          :class="lurkerConnected ? 'good' : 'bad'"
          :title="lurkerConnected ? 'Connected to Lurker' : 'Disconnected from Lurker'"
        ></span>
        <span class="name">LURKER</span>
        <span
          v-if="systemHighlights > 0 && showHighlightBadge"
          class="badge highlight"
          title="unread"
        ></span>
        <span v-if="systemUnread > 0" class="badge">{{ unreadLabel(systemUnread) }}</span>
        <div class="net-actions">
          <button
            type="button"
            class="net-action net-add"
            title="Add network"
            aria-label="Add network"
            @click.stop="openAddNetwork"
            @contextmenu.stop.prevent
          >
            <PlusIcon />
          </button>
          <button
            v-if="showAdminEntry"
            type="button"
            class="net-action net-admin"
            title="Admin panel"
            aria-label="Admin panel"
            @click.stop="openAdmin"
            @contextmenu.stop.prevent
          >
            <ShieldCogIcon />
          </button>
          <button
            type="button"
            class="net-action net-edit"
            :class="{ 'touch-seen': touchSeen }"
            :title="listEditMode ? 'Done editing' : 'Edit the list'"
            :aria-label="listEditMode ? 'Done editing' : 'Edit the list'"
            :aria-pressed="listEditMode"
            @click.stop="listEditMode = !listEditMode"
            @contextmenu.stop.prevent
          >
            <PencilLineIcon />
          </button>
          <button
            type="button"
            class="net-action net-settings"
            title="Settings"
            aria-label="Settings"
            @click.stop="openSettings"
            @contextmenu.stop.prevent
          >
            <SettingsIcon />
          </button>
          <button
            type="button"
            class="net-action"
            title="Hide channel list"
            aria-label="Hide channel list"
            @click.stop="collapseSidebar"
            @contextmenu.stop.prevent
          >
            <ChevronsLeftIcon />
          </button>
        </div>
      </div>
    </div>

    <div v-if="listEditMode" class="edit-bar">
      <span class="edit-hint">Drag <GripVerticalIcon aria-hidden="true" /> to reorder</span>
      <span class="btn-bar"><button type="button" @click="listEditMode = false">Done</button></span>
    </div>

    <div class="buffer-list-scroll">
      <nav
        ref="scroller"
        class="buffer-list"
        :class="{ 'unread-bold': unreadBold, editing: listEditMode }"
        @scroll="scheduleRecompute"
      >
        <!-- Two kind-filtered views of the one global favorites list (queries vs
             channels). A row here is shown instead of under its network. Each
             reorders alone: the server keeps unmentioned favorites' relative order. -->
        <div v-for="section in favoriteSections" :key="section.name" class="net">
          <div
            class="net-head section-head category-head"
            :title="section.collapsed ? `Expand ${section.name}` : `Collapse ${section.name}`"
            @click="categories.setSectionCollapsed(section.id, !section.collapsed)"
          >
            <span class="name">{{ section.name }}</span>
            <div class="net-actions">
              <button
                type="button"
                class="net-action net-fold"
                :title="section.collapsed ? 'Expand section' : 'Collapse section'"
                :aria-label="section.collapsed ? 'Expand section' : 'Collapse section'"
                :aria-expanded="!section.collapsed"
                @click.stop="onSectionFoldClick(section, $event)"
                @contextmenu.stop.prevent
              >
                <ChevronRightIcon v-if="section.collapsed" />
                <ChevronDownIcon v-else />
              </button>
            </div>
          </div>
          <draggable
            v-if="section.shown.length"
            :list="section.shown"
            :disabled="section.collapsed"
            item-key="key"
            tag="ul"
            class="channels"
            :animation="120"
            ghost-class="drag-ghost"
            :filter="dragFilter"
            :prevent-on-filter="false"
            @start="dragging = true"
            @end="onFavoriteDragEnd(section.rows)"
          >
            <template #item="{ element: row }">
              <BufferRow
                :buf="row.buf"
                :network-id="row.networkId"
                cross-network
                :hint="sectionHint(row)"
                :grip="listEditMode && !section.collapsed"
              />
            </template>
          </draggable>
        </div>

        <!-- Custom categories (#1531). A row here is shown instead of under its
             network. A folded category still lists its unread and highlighted
             rows and the active one. -->
        <draggable
          v-if="categoryViews.length"
          :list="categoryViews"
          item-key="id"
          tag="div"
          class="categories"
          handle=".category-head"
          :group="{ name: 'categories', pull: false, put: false }"
          :animation="120"
          ghost-class="drag-ghost"
          :filter="dragFilter"
          :prevent-on-filter="false"
          @start="dragging = true"
          @end="onCategoryDragEnd"
        >
          <template #item="{ element: cat }">
            <div class="net category">
              <div
                class="net-head category-head"
                :title="cat.collapsed ? `Expand ${cat.name}` : `Collapse ${cat.name}`"
                @click="toggleCategoryFold(cat)"
                @contextmenu.prevent="onCategoryContextMenu($event, cat)"
              >
                <span class="name">{{ cat.name }}</span>
                <div class="net-actions">
                  <button
                    type="button"
                    class="net-action net-fold"
                    :title="cat.collapsed ? 'Expand category' : 'Collapse category'"
                    :aria-label="cat.collapsed ? 'Expand category' : 'Collapse category'"
                    :aria-expanded="!cat.collapsed"
                    @click.stop="onCategoryFoldClick(cat, $event)"
                    @contextmenu.stop.prevent
                  >
                    <ChevronRightIcon v-if="cat.collapsed" />
                    <ChevronDownIcon v-else />
                  </button>
                  <button
                    type="button"
                    class="net-action category-menu"
                    title="Category options"
                    aria-label="Category options"
                    @click.stop="onCategoryMenuClick($event, cat)"
                    @contextmenu.stop.prevent
                  >
                    <EllipsisVerticalIcon />
                  </button>
                </div>
                <span
                  v-if="listEditMode"
                  class="drag-grip head-grip"
                  aria-hidden="true"
                  @click.stop
                  @contextmenu.stop.prevent
                  ><GripVerticalIcon
                /></span>
              </div>
              <draggable
                v-if="shownCategoryRows(cat).length"
                :list="shownCategoryRows(cat)"
                item-key="key"
                tag="ul"
                class="channels"
                :group="{ name: `category-${cat.id}`, pull: false, put: false }"
                :disabled="cat.collapsed"
                :animation="120"
                ghost-class="drag-ghost"
                :filter="dragFilter"
                :prevent-on-filter="false"
                @start="dragging = true"
                @end="onCategoryRowsDragEnd(cat)"
              >
                <template #item="{ element: row }">
                  <BufferRow
                    :buf="row.buf"
                    :network-id="row.networkId"
                    cross-network
                    :hint="sectionHint(row)"
                    :grip="listEditMode && !cat.collapsed"
                  />
                </template>
              </draggable>
            </div>
          </template>
        </draggable>

        <!-- Headers drag to reorder (#1629); the order is the one /network move writes. -->
        <draggable
          :list="networkViews"
          item-key="id"
          tag="div"
          class="networks"
          handle=".net-head"
          :group="{ name: 'networks', pull: false, put: false }"
          :animation="120"
          ghost-class="drag-ghost"
          :filter="dragFilter"
          :prevent-on-filter="false"
          @start="onNetworkDragStart"
          @end="onNetworkDragEnd"
        >
          <template #item="{ element: net }">
            <div class="net">
              <div
                class="net-head"
                :class="netHeadClasses(net.id)"
                :title="`Open ${net.name} server buffer`"
                @click="selectNetHead(net)"
                @contextmenu.prevent="
                  networkActions.onNetworkContextMenu(net, $event.clientX, $event.clientY)
                "
              >
                <span class="indicator" :class="stateClass(net.id)"></span>
                <span class="name">{{ net.name }}</span>
                <span
                  v-if="serverHighlights(net.id) > 0 && showHighlightBadge"
                  class="badge highlight"
                  :title="`${serverHighlights(net.id)} highlight${serverHighlights(net.id) === 1 ? '' : 's'}`"
                ></span>
                <span v-if="netHeadCount(net.id) > 0" class="badge">{{
                  unreadLabel(netHeadCount(net.id))
                }}</span>
                <div class="net-actions">
                  <button
                    type="button"
                    class="net-action net-fold"
                    :title="isNetOpen(net.id) ? 'Collapse network' : 'Expand network'"
                    :aria-label="isNetOpen(net.id) ? 'Collapse network' : 'Expand network'"
                    :aria-expanded="isNetOpen(net.id)"
                    @click.stop="onFoldClick(net, $event)"
                    @contextmenu.stop.prevent
                  >
                    <ChevronDownIcon v-if="isNetOpen(net.id)" />
                    <ChevronRightIcon v-else />
                  </button>
                  <button
                    type="button"
                    class="net-action net-add"
                    :disabled="!isNetworkConnected(net)"
                    title="Add channel"
                    aria-label="Add channel"
                    @click.stop="joinChannelModal.open(net.id)"
                    @contextmenu.stop.prevent
                  >
                    <PlusIcon />
                  </button>
                  <button
                    type="button"
                    class="net-action"
                    title="Network options"
                    aria-label="Network options"
                    @click.stop="
                      networkActions.openMenuFromButton(net, $event.currentTarget as Element)
                    "
                    @contextmenu.stop.prevent
                  >
                    <EllipsisVerticalIcon />
                  </button>
                </div>
                <span
                  v-if="listEditMode"
                  class="drag-grip head-grip"
                  aria-hidden="true"
                  @click.stop
                  @contextmenu.stop.prevent
                  ><GripVerticalIcon
                /></span>
              </div>

              <draggable
                v-if="isNetOpen(net.id) && (pinnedBufsByNet[net.id] || []).length"
                :list="pinnedBufsByNet[net.id]"
                item-key="target"
                tag="ul"
                class="channels pinned"
                :animation="120"
                ghost-class="drag-ghost"
                :filter="dragFilter"
                :prevent-on-filter="false"
                @start="dragging = true"
                @end="onPinDragEnd(net.id)"
              >
                <template #item="{ element: buf }">
                  <BufferRow :buf="buf" :network-id="net.id" :grip="listEditMode" />
                </template>
              </draggable>

              <div
                v-if="
                  isNetOpen(net.id) &&
                  (pinnedBufsByNet[net.id] || []).length &&
                  unpinnedBufs(net.id).length
                "
                class="pin-divider"
                aria-hidden="true"
              ></div>

              <!-- Open: the unpinned rows. Folded: only the network's unread and
                   highlighted rows, and the active one. -->
              <ul v-if="plainRows(net.id).length" class="channels">
                <BufferRow
                  v-for="buf in plainRows(net.id)"
                  :key="buf.target"
                  :buf="buf"
                  :network-id="net.id"
                />
              </ul>
            </div>
          </template>
        </draggable>
        <p v-if="!networks.networks.length" class="empty">
          No networks yet —
          <span class="empty-wide">add one with the + button.</span>
          <!-- A phone has no + here: Add network is in the top bar's menu (#1484). -->
          <span class="empty-phone">add one from the ⋮ menu.</span>
        </p>
      </nav>
      <button
        v-if="unreadAbove"
        type="button"
        class="unread-edge top"
        :class="{ 'is-highlight': highlightAbove }"
        title="Unread buffers above — click to scroll into view"
        aria-label="Scroll to unread buffers above"
        @click="scrollToUnread('up')"
      ></button>
      <button
        v-if="unreadBelow"
        type="button"
        class="unread-edge bottom"
        :class="{ 'is-highlight': highlightBelow }"
        title="Unread buffers below — click to scroll into view"
        aria-label="Scroll to unread buffers below"
        @click="scrollToUnread('down')"
      ></button>
    </div>
  </div>
</template>

<script lang="ts">
// Where the list was scrolled to when it was last taken down. Outside the
// component: the phone layout unmounts the list for every buffer it opens.
let leftAtScrollTop = 0;
</script>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import draggable from 'vuedraggable';
import { listEditMode, isTouchPress, touchSeen } from '../../lib/listEditMode.js';
import BufferRow from './BufferRow.vue';
import { useNetworksStore, type Network } from '../../stores/networks.js';
import { keyFor, useBuffersStore, type Buffer } from '../../stores/buffers.js';
import { SYSTEM_KEY } from '../../lib/virtualBuffers.js';
import { connected as lurkerConnected } from '../../composables/useSocket.js';
import { usePinsStore } from '../../stores/pins.js';
import { useFavoritesStore, type FavoriteEntry } from '../../stores/favorites.js';
import { useCategoriesStore } from '../../stores/categories.js';
import { useToastsStore } from '../../stores/toasts.js';
import { useContextMenu, type ContextMenuItem } from '../../composables/useContextMenu.js';
import { useIgnoresStore } from '../../stores/ignores.js';
import { useSettingsStore } from '../../stores/settings.js';
import { useAuthStore } from '../../stores/auth.js';
import { useNetworkActions } from '../../composables/useNetworkActions.js';
import { bufferLabelIn } from '../../composables/useDisplayNames.js';
import { useNetworkEditor } from '../../composables/useNetworkEditor.js';
import { useJoinChannelModal } from '../../composables/useJoinChannelModal.js';
import { unreadLabel } from '../../utils/unreadLabel.js';
import { isChannelTarget } from '../../../../shared/channels.js';
import { bufferSortKey } from '../../utils/bufferOrder.js';
import { closedNetworkRows, listedWhenFolded } from '../../utils/networkFold.js';
import { hidesMutedRow } from '../../utils/mutedRows.js';
import {
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronsLeftIcon,
  EllipsisVerticalIcon,
  GripVerticalIcon,
  PencilLineIcon,
  PlusIcon,
  SettingsIcon,
  ShieldCogIcon,
  TrashIcon,
} from '@lucide/vue';

const networks = useNetworksStore();
const buffers = useBuffersStore();

// Sortable's filter (#1658): true refuses the drag. A mouse always drags; a finger
// only in edit mode, on a grip. A refused press still scrolls, taps or opens the menu
// (prevent-on-filter is off). Not a handle: that would bind the mouse to the grip too.
const dragFilter = (evt: Event): boolean => {
  if (!isTouchPress(evt)) return false;
  // Once a touch is seen, the LURKER row shows the edit button.
  touchSeen.value = true;
  if (!listEditMode.value) return true;
  const target = evt.target;
  return !(target instanceof Element && target.closest('.drag-grip'));
};
// A phone leaving the list screen ends edit mode.
onBeforeUnmount(() => {
  listEditMode.value = false;
});
const pins = usePinsStore();
const favorites = useFavoritesStore();
const categories = useCategoriesStore();
const toasts = useToastsStore();
const contextMenu = useContextMenu();
const ignores = useIgnoresStore();
const settings = useSettingsStore();
const auth = useAuthStore();
const networkActions = useNetworkActions();
const networkEditor = useNetworkEditor();
const joinChannelModal = useJoinChannelModal();
const router = useRouter();

// The modal is rendered by the chat shell, which watches networkEditor.isOpen.
function openAddNetwork(): void {
  networkEditor.open();
}

function openSettings(): void {
  router.push('/settings').catch((err) => console.error('[BufferList] open settings failed', err));
}

const showAdminEntry = computed(() => auth.isAdmin);
function openAdmin(): void {
  router.push('/admin').catch((err) => console.error('[BufferList] open admin failed', err));
}

function isNetworkConnected(net: Network): boolean {
  return networks.states[net.id]?.state === 'connected';
}

// System buffer (#355). Its unread count is server-computed (notable lines only).
// selectSystem goes through activate() so the read-state lifecycle runs.
const isSystemActive = computed(() => networks.activeKey === SYSTEM_KEY);
const systemBuf = computed(() => buffers.byKey(SYSTEM_KEY));
const systemUnread = computed(() =>
  countFor(systemBuf.value?.unread || 0, systemBuf.value?.highlighted || 0),
);
const systemHighlights = computed(() => systemBuf.value?.highlighted || 0);
function selectSystem(): void {
  buffers.activate(null, SYSTEM_KEY);
}
function collapseSidebar(): void {
  settings.setValue('look.layout.show_channel_list', false);
}

// look.buffer_list.unread_display: full = highlight dot + unread count,
// highlights = dot + highlight count, badge = dot only, off = nothing.
const unreadBold = computed(() => !!settings.effective('look.buffer_list.unread_bold'));
const unreadDisplay = computed(() => String(settings.effective('look.buffer_list.unread_display')));
const showHighlightBadge = computed(() => unreadDisplay.value !== 'off');
function countFor(unread: number, highlights: number): number {
  if (unreadDisplay.value === 'full') return unread;
  if (unreadDisplay.value === 'highlights') return highlights;
  return 0;
}

// A muted buffer (an ignore rule carrying NOUNREAD, #359) counts highlights only.
// Every DM line is a highlight, so the server reports only real highlight
// matches for a muted DM (#1192).
function isChannelMuted(buf: Buffer | null): boolean {
  return !!buf && buf.networkId != null && ignores.bufferMutesUnread(buf.networkId, buf.target);
}
// The inner arrays are spliced, never replaced, so vuedraggable's bound array
// reference stays stable across syncs.
const pinnedBufsByNet = reactive<Record<number, Buffer[]>>({});
const dragging = ref(false);

function isServerBuffer(buf: Buffer): boolean {
  return buf.target.startsWith(':server:');
}

function serverTarget(networkId: number): string {
  return `:server:${networkId}`;
}

function serverBuf(networkId: number): Buffer | null {
  return buffers.findByTarget(networkId, serverTarget(networkId));
}

function serverUnread(networkId: number): number {
  return serverBuf(networkId)?.unread || 0;
}

function serverHighlights(networkId: number): number {
  return serverBuf(networkId)?.highlighted || 0;
}

function bufferOrder(buf: Buffer): number {
  if (isChannelTarget(buf.target)) return 0;
  return 1;
}

// Shared with keyboard nav and the quick switcher so they walk the sidebar's order (#724).
const sortKey = bufferSortKey;

// A buffer filed in FRIENDS/FAVORITES or a custom category (#1531) renders
// there, not under its network. Returns the previous set when the keys match:
// a new set re-sorts every network's rows.
const filedKeys = computed<Set<string>>((prev) => {
  const next = new Set([...favorites.favoriteKeys, ...categories.memberKeys]);
  return prev && prev.size === next.size && [...next].every((k) => prev.has(k)) ? prev : next;
});
function isFavoriteBuf(b: Buffer): boolean {
  return filedKeys.value.has(b.key);
}

// "Hide Muted Channels" (#1034). Only asked of unpinned, unfavorited rows.
function isHiddenMuted(networkId: number, buf: Buffer): boolean {
  const hideMuted = !!networks.networkById(networkId)?.hide_muted;
  return hidesMutedRow({
    hideMuted,
    muted: hideMuted && isChannelMuted(buf),
    highlighted: buf.highlighted,
    active: isActive(networkId, buf.target),
    kept: false,
  });
}

const NO_ROWS: Buffer[] = [];

// Every network's casemapping as one string: the mirrors re-sync when one is
// declared, and nothing else about a network's state re-runs them.
const casemappings = computed(() =>
  networks.networks.map((n) => networks.states[n.id]?.casemapping ?? '').join(','),
);

// Returns the previous lists, and the previous map, where the rows are
// unchanged, so a computed re-run by every line re-renders nothing (#1619).
function steady<K, R>(prev: Map<K, R[]> | undefined, next: Map<K, R[]>): Map<K, R[]> {
  if (!prev) return next;
  let same = prev.size === next.size;
  for (const [key, rows] of next) {
    const before = prev.get(key);
    if (before && before.length === rows.length && before.every((r, i) => r === rows[i])) {
      next.set(key, before);
    } else {
      same = false;
    }
  }
  return same ? prev : next;
}

const buffersByNet = computed(() => {
  const out = new Map<number, Buffer[]>();
  for (const b of buffers.list) {
    if (b.networkId == null) continue;
    const id = Number(b.networkId);
    const rows = out.get(id);
    if (rows) rows.push(b);
    else out.set(id, [b]);
  }
  return out;
});

// Reads only what places a row, never its unread state, so an arriving line
// leaves it cached (#1619).
const placedUnpinnedByNet = computed(() => {
  const out = new Map<number, Buffer[]>();
  for (const net of networks.networks) {
    const pinnedSet = new Set(pins.forNetwork(net.id));
    const rows = (buffersByNet.value.get(net.id) ?? [])
      .filter(
        (b) => !isServerBuffer(b) && !(b.id != null && pinnedSet.has(b.id)) && !isFavoriteBuf(b),
      )
      .map((buf) => ({ buf, order: bufferOrder(buf), key: sortKey(buf.target) }))
      .toSorted((a, b) => a.order - b.order || a.key.localeCompare(b.key))
      .map((r) => r.buf);
    out.set(net.id, rows);
  }
  return out;
});

const unpinnedByNet = computed<Map<number, Buffer[]>>((prev) => {
  const out = new Map<number, Buffer[]>();
  for (const net of networks.networks) {
    const rows = placedUnpinnedByNet.value.get(net.id) ?? NO_ROWS;
    out.set(net.id, net.hide_muted ? rows.filter((b) => !isHiddenMuted(net.id, b)) : rows);
  }
  return steady(prev, out);
});
function unpinnedBufs(networkId: number): Buffer[] {
  return unpinnedByNet.value.get(networkId) ?? NO_ROWS;
}

function isNetOpen(networkId: number): boolean {
  return !networks.isFolded(networkId);
}
function toggleFold(net: Network): void {
  networks.setCollapsed(net.id, isNetOpen(net.id));
}
// The header's buttons show while anything in it has focus, so a mouse click
// gives the focus up. A keyboard press (detail 0) keeps it.
function onFoldClick(net: Network, e: MouseEvent): void {
  toggleFold(net);
  if (e.detail > 0) (e.currentTarget as HTMLElement | null)?.blur();
}
// What each closed network lists, by network id. Absent = open.
const closedRows = computed<Map<number, Buffer[]>>((prev) => {
  const out = new Map<number, Buffer[]>();
  for (const net of networks.networks) {
    if (isNetOpen(net.id)) continue;
    out.set(
      net.id,
      closedNetworkRows([...(pinnedBufsByNet[net.id] || []), ...unpinnedBufs(net.id)], {
        isUnread: (b) => b.unread > 0 && !isChannelMuted(b),
        isActive: (b) => isActive(net.id, b.target),
      }),
    );
  }
  return steady(prev, out);
});
function plainRows(networkId: number): Buffer[] {
  return closedRows.value.get(networkId) ?? unpinnedBufs(networkId);
}
function netHeadCount(networkId: number): number {
  return countFor(serverUnread(networkId), serverHighlights(networkId));
}

// Pinned targets with no open buffer (the pin persists on the server) are
// left out.
function syncPinned(): void {
  if (dragging.value) return;
  for (const net of networks.networks) {
    const bufById = new Map<number, Buffer>();
    for (const b of buffersByNet.value.get(net.id) ?? []) {
      if (b.id != null) bufById.set(b.id, b);
    }
    const list = pins
      .forNetwork(net.id)
      .map((id) => bufById.get(id))
      .filter((b): b is Buffer => !!b && !isFavoriteBuf(b));
    if (!pinnedBufsByNet[net.id]) {
      pinnedBufsByNet[net.id] = list;
    } else {
      const arr = pinnedBufsByNet[net.id];
      arr.splice(0, arr.length, ...list);
    }
  }
  const live = new Set(networks.networks.map((n) => n.id));
  for (const k of Object.keys(pinnedBufsByNet)) {
    if (!live.has(Number(k))) delete pinnedBufsByNet[Number(k)];
  }
}

// Re-syncs on structural changes only. Favorites are watched so that
// favoriting a pinned buffer leaves no duplicate row in the pinned section.
watch(
  () => [
    pins.byNetwork,
    networks.networks.map((n) => n.id),
    Object.keys(buffers.buffers),
    favorites.entries,
    categories.categories,
    casemappings.value,
  ],
  syncPinned,
  { deep: true, immediate: true },
);

function onPinDragEnd(networkId: number): void {
  dragging.value = false;
  const list = pinnedBufsByNet[networkId] || [];
  pins.reorder(
    networkId,
    list.map((b) => b.id).filter((id): id is number => id != null),
  );
  catchUpAfterDrag('pins');
}

// FRIENDS/FAVORITES rows are mirrored into stable reactive arrays so
// vuedraggable's array refs survive re-syncs. Entries whose buffer has not
// materialized (favorites-changed can outrun hydration) are skipped until it lands.
interface FavoriteRow {
  key: string;
  bufferId: number;
  // Non-null: only real IRC buffers are favoritable.
  networkId: number;
  networkName: string;
  buf: Buffer;
}

// One fold for every network: this asks whether two rows read alike, not
// whether two names are one buffer. By the printed name (#1698), so naming
// one of two #ops apart drops the hint, and naming two alike raises it.
function shownName(row: FavoriteRow): string {
  return bufferLabelIn(networks, settings, row.networkId, row.buf.target).toLowerCase();
}

// Section rows are cross-network, so two can share a name. The network hint
// renders only for those.
const duplicateFavoriteNames = computed(() => {
  const counts = new Map<string, number>();
  const categoryRows = categoryViews.flatMap((c) => c.rows);
  for (const r of [...friendRows, ...favoriteChannelRows, ...categoryRows]) {
    const k = shownName(r);
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  return new Set([...counts].filter(([, n]) => n > 1).map(([k]) => k));
});

// The shortest prefix of the network name that is unique among the user's
// networks.
const networkAbbrevs = computed(() => {
  const names = networks.networks.map((n) => [n.id, n.name.toLowerCase()] as const);
  const out = new Map<number, string>();
  for (const [id, name] of names) {
    let len = 1;
    while (
      len < name.length &&
      names.some(([otherId, other]) => otherId !== id && other.startsWith(name.slice(0, len)))
    ) {
      len += 1;
    }
    out.set(id, name.slice(0, len));
  }
  return out;
});

// Empty when no other section row shares the name.
function sectionHint(row: FavoriteRow): string {
  if (!duplicateFavoriteNames.value.has(shownName(row))) return '';
  return networkAbbrevs.value.get(row.networkId) || row.networkName;
}
const friendRows = reactive<FavoriteRow[]>([]);
const favoriteChannelRows = reactive<FavoriteRow[]>([]);
// Only non-empty sections render: an empty `.net` div still carries padding
// and the `.net + .net` separator.
const SECTIONS = [
  { id: 'friends', name: 'FRIENDS', rows: friendRows },
  { id: 'favorites', name: 'FAVORITES', rows: favoriteChannelRows },
] as const;
const foldedSectionRows = computed<Map<string, FavoriteRow[]>>((prev) => {
  const out = new Map<string, FavoriteRow[]>();
  for (const s of SECTIONS) {
    if (categories.sectionCollapsed[s.id]) out.set(s.id, s.rows.filter(listedFolded));
  }
  return steady(prev, out);
});
const favoriteSections = computed(() =>
  SECTIONS.filter((s) => s.rows.length > 0).map((s) => ({
    ...s,
    collapsed: categories.sectionCollapsed[s.id],
    shown: foldedSectionRows.value.get(s.id) ?? s.rows,
  })),
);

function toRows(entries: FavoriteEntry[]): FavoriteRow[] {
  return entries.flatMap((e) => {
    const buf = buffers.findByTarget(e.networkId, e.target);
    return buf
      ? [
          {
            key: buf.key,
            bufferId: e.bufferId,
            networkId: e.networkId,
            networkName: networks.networkById(e.networkId)?.name || `net:${e.networkId}`,
            buf,
          },
        ]
      : [];
  });
}

function syncFavorites(): void {
  if (dragging.value) return;
  const secs = favorites.sections;
  friendRows.splice(0, friendRows.length, ...toRows(secs.friends));
  favoriteChannelRows.splice(0, favoriteChannelRows.length, ...toRows(secs.channels));
}

watch(() => [favorites.entries, Object.keys(buffers.buffers), casemappings.value], syncFavorites, {
  deep: true,
  immediate: true,
});

// Mirrored for drag (#1629): vuedraggable reorders this array in place, and
// the store's is replaced whole. Not synced during a drag or while a dropped
// order is in flight, or the header would jump back for a round trip.
const networkViews = reactive<Network[]>([]);
let networkReorders = 0;
function syncNetworks(): void {
  if (dragging.value || networkReorders > 0) return;
  networkViews.splice(0, networkViews.length, ...networks.networks);
}
// Watches the list's identity and membership only; a network's fields are
// read live through the same objects.
watch(() => [...networks.networks], syncNetworks, { immediate: true });

// The order a drag began with. A drop is compared against this and not the
// store, which another device may reorder mid-drag: a header put back where
// it was must not send the old order over theirs.
let networkDragFrom: number[] = [];
function onNetworkDragStart(): void {
  dragging.value = true;
  networkDragFrom = networkViews.map((n) => n.id);
}

// A set that no longer matches (a network added or deleted elsewhere
// mid-drag) is refused with the true list, which the store takes.
async function onNetworkDragEnd(): Promise<void> {
  dragging.value = false;
  const ids = networkViews.map((n) => n.id);
  const moved = ids.some((id, i) => id !== networkDragFrom[i]);
  catchUpAfterDrag('networks');
  if (!moved) {
    // Take whatever the store learned during the drag.
    syncNetworks();
    return;
  }
  networkReorders++;
  try {
    await networks.reorder(ids);
  } catch (err) {
    toasts.push({
      kind: 'error',
      title: 'Networks not reordered',
      body: (err as { message?: string })?.message || 'could not save the order',
    });
  } finally {
    networkReorders--;
    syncNetworks();
  }
}

// Custom categories (#1531), mirrored like the favorites. A view is matched
// to its category by id.
interface CategoryView {
  id: number;
  name: string;
  collapsed: boolean;
  rows: FavoriteRow[];
}
const categoryViews = reactive<CategoryView[]>([]);

function syncCategories(): void {
  if (dragging.value) return;
  const next = categories.sections.map((c) => {
    const view = categoryViews.find((v) => v.id === c.id) ?? {
      id: c.id,
      name: c.name,
      collapsed: c.collapsed,
      rows: [],
    };
    view.name = c.name;
    view.collapsed = c.collapsed;
    view.rows.splice(0, view.rows.length, ...toRows(c.buffers));
    return view;
  });
  categoryViews.splice(0, categoryViews.length, ...next);
}

watch(
  () => [categories.categories, Object.keys(buffers.buffers), casemappings.value],
  syncCategories,
  {
    deep: true,
    immediate: true,
  },
);

function listedFolded(row: FavoriteRow): boolean {
  return listedWhenFolded({
    highlighted: row.buf.highlighted,
    unread: row.buf.unread > 0 && !isChannelMuted(row.buf),
    active: isActive(row.networkId, row.buf.target),
  });
}
function onSectionFoldClick(
  section: { id: 'friends' | 'favorites'; collapsed: boolean },
  e: MouseEvent,
): void {
  categories.setSectionCollapsed(section.id, !section.collapsed);
  if (e.detail > 0) (e.currentTarget as HTMLElement | null)?.blur();
}

// The open list is the mirror's own array, the one a drag reorders.
const foldedCategoryRows = computed<Map<number, FavoriteRow[]>>((prev) => {
  const out = new Map<number, FavoriteRow[]>();
  for (const cat of categoryViews) {
    if (!cat.collapsed) continue;
    out.set(cat.id, cat.rows.filter(listedFolded));
  }
  return steady(prev, out);
});
function shownCategoryRows(cat: CategoryView): FavoriteRow[] {
  return foldedCategoryRows.value.get(cat.id) ?? cat.rows;
}

function toggleCategoryFold(cat: CategoryView): void {
  categories.setCollapsed(cat.id, !cat.collapsed);
}
function onCategoryFoldClick(cat: CategoryView, e: MouseEvent): void {
  toggleCategoryFold(cat);
  if (e.detail > 0) (e.currentTarget as HTMLElement | null)?.blur();
}

// Built when it opens, so each item acts on the category as it is then.
function categoryMenuItems(cat: CategoryView): ContextMenuItem[] {
  return [
    {
      label: 'Rename Category…',
      icon: PencilLineIcon,
      onClick: () => categories.openRename(cat.id),
    },
    { divider: true },
    {
      // Its buffers go back under their networks; nothing is closed.
      label: 'Delete Category',
      icon: TrashIcon,
      onClick: () => categories.remove(cat.id),
    },
  ];
}
function onCategoryContextMenu(e: MouseEvent, cat: CategoryView): void {
  contextMenu.open(categoryMenuItems(cat), e.clientX, e.clientY);
}
function onCategoryMenuClick(e: MouseEvent, cat: CategoryView): void {
  const button = e.currentTarget as Element;
  const rect = button.getBoundingClientRect();
  contextMenu.open(categoryMenuItems(cat), rect.left, rect.bottom + 2, button);
}

// Anything stale (a category made or deleted elsewhere mid-drag) fails the
// server's set check, and its echo corrects this list.
function onCategoryDragEnd(): void {
  dragging.value = false;
  categories.reorder(categoryViews.map((c) => c.id));
  catchUpAfterDrag('categories');
}

// Sends the category's full order: the dragged rows permuted within the slots
// they held, entries with no buffer in this tab left in place.
function onCategoryRowsDragEnd(cat: CategoryView): void {
  dragging.value = false;
  const stored = categories.byId(cat.id)?.buffers ?? [];
  const known = new Set(stored.map((e) => e.bufferId));
  const dragged = cat.rows.filter((r) => known.has(r.bufferId));
  const draggedIds = new Set(dragged.map((r) => r.bufferId));
  let i = 0;
  categories.reorderBuffers(
    cat.id,
    stored.map((e) => (draggedIds.has(e.bufferId) ? dragged[i++].bufferId : e.bufferId)),
  );
  catchUpAfterDrag('categories');
}

// The mirrors share one `dragging` guard, so an echo landing mid-drag is
// skipped by all of them. The dragged mirror is not caught up: it keeps its
// dropped order until its own echo, or the row would snap back.
function catchUpAfterDrag(dragged: 'pins' | 'favorites' | 'categories' | 'networks'): void {
  if (dragged !== 'pins') syncPinned();
  if (dragged !== 'favorites') syncFavorites();
  if (dragged !== 'categories') syncCategories();
  if (dragged !== 'networks') syncNetworks();
  // Re-measure the unread bars once the drop animation has settled.
  setTimeout(scheduleRecompute, 200);
}

function onFavoriteDragEnd(rows: FavoriteRow[]): void {
  dragging.value = false;
  // Sends the full global order with the dragged section's ids permuted in
  // place: a section-only subset would demote favorites with no materialized
  // buffer and the other section's entries. Dragged rows the store no longer
  // knows are dropped so the slot count matches.
  const known = new Set(favorites.entries.map((e) => e.bufferId));
  const dragged = rows.filter((r) => known.has(r.bufferId));
  const draggedIds = new Set(dragged.map((r) => r.bufferId));
  let i = 0;
  const full = favorites.entries.map((e) =>
    draggedIds.has(e.bufferId) ? dragged[i++].bufferId : e.bufferId,
  );
  favorites.reorder(full);
  catchUpAfterDrag('favorites');
}

// A folded network stays folded: only the chevron opens it.
function selectNetHead(net: Network): void {
  select(net.id, serverTarget(net.id));
}

function select(networkId: number, target: string): void {
  buffers.activate(networkId, target);
}

function isActive(networkId: number, target: string): boolean {
  const key = keyFor(networkId, target);
  return key != null && networks.activeKey === key;
}

function stateClass(networkId: number): string {
  const s = networks.states[networkId]?.state;
  if (s === 'connected') return 'good';
  if (s === 'connecting' || s === 'reconnecting') return 'warn';
  return 'bad';
}

// The header doubles as the server buffer's row, so it carries the same
// unread/highlighted classes. Headers read this and not the active key, which
// changes with every buffer.
const activeServerNet = computed(
  () => networks.networks.find((n) => isActive(n.id, serverTarget(n.id)))?.id ?? null,
);
function netHeadClasses(networkId: number): Record<string, boolean> {
  return {
    active: activeServerNet.value === networkId,
    unread: serverUnread(networkId) > 0,
    highlighted: serverHighlights(networkId) > 0,
  };
}

// An accent bar at the top or bottom edge when unread buffers are scrolled
// past it.
const scroller = ref<HTMLElement | null>(null);
const unreadAbove = ref(false);
const unreadBelow = ref(false);
const highlightAbove = ref(false);
const highlightBelow = ref(false);

// A row is out of view only when fully past an edge. The bar takes the
// highlight colour when any off-screen row that way is a highlight.
function recomputeEdges(): void {
  const sc = scroller.value;
  if (!sc) {
    unreadAbove.value = unreadBelow.value = false;
    highlightAbove.value = highlightBelow.value = false;
    return;
  }
  const view = sc.getBoundingClientRect();
  let above = false;
  let below = false;
  let hlAbove = false;
  let hlBelow = false;
  for (const el of sc.querySelectorAll('.unread, .highlighted')) {
    const r = el.getBoundingClientRect();
    const isHighlight = el.classList.contains('highlighted');
    if (r.bottom <= view.top + 1) {
      above = true;
      hlAbove = hlAbove || isHighlight;
    } else if (r.top >= view.bottom - 1) {
      below = true;
      hlBelow = hlBelow || isHighlight;
    }
  }
  unreadAbove.value = above;
  unreadBelow.value = below;
  highlightAbove.value = hlAbove;
  highlightBelow.value = hlBelow;
}

// One measure per frame: getBoundingClientRect forces layout.
let rafId = 0;
function scheduleRecompute(): void {
  if (rafId) return;
  rafId = requestAnimationFrame(() => {
    rafId = 0;
    recomputeEdges();
  });
}

function scrollToUnread(dir: 'up' | 'down'): void {
  const sc = scroller.value;
  if (!sc) return;
  const view = sc.getBoundingClientRect();
  let target: Element | null = null;
  let best = dir === 'up' ? -Infinity : Infinity;
  for (const el of sc.querySelectorAll('.unread, .highlighted')) {
    const r = el.getBoundingClientRect();
    if (dir === 'up' && r.bottom <= view.top + 1) {
      if (r.bottom > best) {
        best = r.bottom;
        target = el;
      }
    } else if (dir === 'down' && r.top >= view.bottom - 1) {
      if (r.top < best) {
        best = r.top;
        target = el;
      }
    }
  }
  target?.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

// Rows of context kept above and below the active row, like vim's scrolloff.
// The target scrollTop is computed: smooth scrollIntoView({ block: 'nearest' })
// collapsed the look-ahead to ~1 row under repeated Alt+arrow (#388).
const SCROLLOFF_ROWS = 3;

function scrollActiveIntoZone(behavior: ScrollBehavior): void {
  const sc = scroller.value;
  if (!sc) return;
  const el = sc.querySelector<HTMLElement>('.net-head.active, .channels li.active');
  if (!el) return;
  const scRect = sc.getBoundingClientRect();
  const elRect = el.getBoundingClientRect();
  const rowH = elRect.height;
  if (rowH <= 0) return;
  // The LURKER header is outside this scroller (#411): no sticky inset to subtract.
  const topEdge = scRect.top;
  const bottomEdge = scRect.bottom;
  // Capped at what centering needs, so a short viewport centers the row.
  const margin = Math.min(SCROLLOFF_ROWS * rowH, Math.max(0, (bottomEdge - topEdge - rowH) / 2));
  let delta = 0;
  if (elRect.top < topEdge + margin) {
    delta = elRect.top - (topEdge + margin);
  } else if (elRect.bottom > bottomEdge - margin) {
    delta = elRect.bottom - (bottomEdge - margin);
  }
  // The browser clamps the target to the scroll range.
  if (Math.abs(delta) < 1) return;
  sc.scrollTo({ top: sc.scrollTop + delta, behavior });
}

async function ensureActiveVisible(): Promise<void> {
  await nextTick();
  scrollActiveIntoZone('smooth');
}
watch(
  () => networks.activeKey,
  () => {
    ensureActiveVisible().catch((err) => console.error('[BufferList] scroll active failed', err));
  },
);

let resizeObserver: ResizeObserver | null = null;
let rowObserver: MutationObserver | null = null;
onMounted(() => {
  // Restores where the list was left first: the phone's list has no selected
  // buffer to find and is remounted on every return (#1527).
  void (async () => {
    await nextTick();
    if (scroller.value && leftAtScrollTop > 0) scroller.value.scrollTop = leftAtScrollTop;
    scrollActiveIntoZone('auto');
  })();
  // ResizeObserver is missing in some test contexts.
  if (typeof ResizeObserver !== 'undefined' && scroller.value) {
    resizeObserver = new ResizeObserver(scheduleRecompute);
    resizeObserver.observe(scroller.value);
  }
  // Observed in the DOM, not onUpdated: rows inside the draggable lists
  // re-render without this component updating. The bars sit outside the
  // scroller, so what recomputeEdges writes cannot retrigger it.
  if (typeof MutationObserver !== 'undefined' && scroller.value) {
    rowObserver = new MutationObserver(scheduleRecompute);
    rowObserver.observe(scroller.value, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class'],
    });
  }
  recomputeEdges();
});
onBeforeUnmount(() => {
  leftAtScrollTop = scroller.value?.scrollTop ?? 0;
  resizeObserver?.disconnect();
  resizeObserver = null;
  rowObserver?.disconnect();
  rowObserver = null;
  if (rafId) cancelAnimationFrame(rafId);
});
</script>

<style scoped>
/* BufferRow draws .label, .badge, .row-actions and .net-hint, so rules ending
   on one need :deep(). The row's <li> is its root and is styled directly. */
/* A column of the fixed LURKER header (#411) and the scroll region. */
.buffer-list-frame {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
/* Positioned so the unread bars pin to the scroll viewport, not the frame. */
.buffer-list-scroll {
  flex: 1;
  min-height: 0;
  position: relative;
  display: flex;
  flex-direction: column;
}
.buffer-list {
  flex: 1;
  min-height: 0;
  overflow: auto;
  /* No top padding: the first group sits flush under the fixed header, in line
     with the topic bar. */
  padding: 0 0 var(--space-2);
}
/* The button is taller than its 3px ::before stripe only for the hit area. */
.unread-edge {
  position: absolute;
  left: 0;
  right: 0;
  height: 12px;
  margin: 0;
  padding: 0;
  border: none;
  background: transparent;
  cursor: pointer;
  z-index: var(--z-raised);
}
/* Overrides the global button:hover background. */
.unread-edge:hover {
  background: transparent;
}
/* One pixel up over the LURKER header's rule, the stripe a pixel taller: set
   flush against the header, a seam opened and rows showed through it (#1511). */
.unread-edge.top {
  top: -1px;
}
.unread-edge.bottom {
  bottom: 0;
}
.unread-edge::before {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  height: 3px;
  /* The list's accent, not the unread row colour: a theme with white unread
     names would get a white bar. */
  background: var(--buffer-accent);
}
.unread-edge.top::before {
  top: 0;
  height: 4px;
}
.unread-edge.bottom::before {
  bottom: 0;
}
.unread-edge.is-highlight::before {
  background: var(--buffer-highlight);
}
.unread-edge:hover::before {
  height: 5px;
}
/* The top stripe's first pixel is over the header's rule. */
.unread-edge.top:hover::before,
.unread-edge.top:focus-visible::before {
  height: 6px;
}
.unread-edge:focus-visible::before {
  height: 5px;
  outline: 1px solid var(--fg);
  outline-offset: -1px;
}
.net {
  padding: var(--space-2) 0 var(--space-3);
}
.net + .net,
/* The categories and the networks each sit in a wrapper of their own; the rule
   carries across the wrappers' edges. */
.net + .categories > .net:first-child,
.net + .networks > .net:first-child,
.categories + .networks > .net:first-child {
  border-top: 1px solid var(--buffer-border);
  margin-top: var(--space-2);
}
/* A header-only network (folded or empty) drops the padding that spaces rows
   off the next rule. */
.net:not(.system-net):not(:has(> .channels)) {
  padding-bottom: 0;
}
/* The fixed LURKER header (#411), sized to the topic bar beside it (#355). */
.system-net {
  padding: 0;
  border-bottom: 1px solid var(--buffer-border);
  background: var(--buffer-bg);
}
.system-net .net-head {
  padding-block: var(--space-4);
  /* Lines the inline controls up with the network headers' absolute actions at
     right: var(--space-2) (#411). */
  padding-inline-end: var(--space-2);
}
.net-head {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-2) var(--space-5);
  color: var(--buffer-muted);
  text-transform: uppercase;
  letter-spacing: 0.04em;
  cursor: pointer;
  border-left: 2px solid transparent;
  position: relative;
  /* A long press on a phone would select the name (#1528). */
  -webkit-user-select: none;
  user-select: none;
}
/* Any touch screen, a tablet in the desktop layout included: nothing there
   hovers or selects a category's header to reveal its buttons. */
@media (hover: none) {
  .category-head .net-actions {
    opacity: 1;
    pointer-events: auto;
  }
}
/* The network hint sits inside the label, so the label's ellipsis clips it. */
:deep(.net-hint) {
  color: var(--buffer-muted);
  margin-inline-start: var(--space-2);
}
/* (hover: hover) avoids the iOS sticky-hover two-tap on touch devices in the
   desktop layout (#11). */
@media (hover: hover) {
  .net-head:hover {
    background: var(--buffer-selected-bg);
  }
}
.net-head.active {
  background: var(--buffer-selected-bg);
  border-left-color: var(--buffer-accent);
}

/* pointer-events: none while hidden: the actions overlay the badge, and an
   invisible overlay would swallow taps meant for the row on touch devices. */
.net-actions {
  position: absolute;
  right: var(--space-2);
  top: 50%;
  transform: translateY(-50%);
  display: flex;
  background: none;
  opacity: 0;
  pointer-events: none;
  /* No opacity transition, here or on a row's actions: starting one costs
     Safari a pass over the whole list (3-5ms at 1,440 rows), on every row the
     pointer crosses (#1619). */
}
.net-action {
  padding: 0 var(--space-2);
  background: none;
  border: none;
  color: var(--buffer-accent);
  cursor: pointer;
  font: inherit;
  line-height: 1;
}
.net-head.active .net-actions,
.net-head:focus-within .net-actions {
  opacity: 1;
  pointer-events: auto;
}
/* A network header's actions are absolute and would overlap its badge; the
   LURKER header's are inline. */
.net:not(.system-net) .net-head.active .badge,
.net:not(.system-net) .net-head:focus-within .badge {
  visibility: hidden;
}
@media (hover: hover) {
  .net-head:hover .net-actions {
    opacity: 1;
    pointer-events: auto;
  }
  .net:not(.system-net) .net-head:hover .badge {
    visibility: hidden;
  }
  .net-head:hover .net-action:disabled {
    opacity: 0.35;
  }
  .net-action:hover {
    color: var(--buffer-header);
  }
}
.net-action:disabled {
  pointer-events: none;
}
/* Phone layout (#1527): the fold chevron is a network header's only control,
   always shown and stretched to the row's edges. Its add and menu buttons hide;
   the server buffer's kebab has the menu, as iOS gives no long-press. */
@media (max-width: 768px) {
  .system-net .net-actions {
    display: none;
  }
  .net:not(.system-net) .net-actions {
    position: static;
    transform: none;
    opacity: 1;
    pointer-events: auto;
    align-self: stretch;
    margin-block: calc(-1 * var(--space-2));
    margin-inline-end: calc(-1 * var(--space-5));
  }
  .net:not(.system-net) .net-action:not(.net-fold) {
    display: none;
  }
  .net-fold {
    display: flex;
    align-items: center;
    justify-content: center;
    min-width: 48px;
  }
  .net:not(.system-net) .net-head.active .badge,
  .net:not(.system-net) .net-head:focus-within .badge,
  .net:not(.system-net) .net-head:hover .badge {
    visibility: visible;
  }
}

/* LURKER header (#411): the actions are in flow beside the unread count. */
.system-net .net-actions {
  position: static;
  transform: none;
  opacity: 1;
  pointer-events: auto;
}
/* Hover devices only: touch has no hover to reveal the buttons, and
   display: none makes them unfocusable, so :focus-within could not either. */
@media (hover: hover) {
  .system-net .net-add,
  .system-net .net-admin,
  .system-net .net-settings {
    display: none;
  }
  .system-net .net-head:hover .net-add,
  .system-net .net-head:hover .net-admin,
  .system-net .net-head:hover .net-settings,
  .system-net .net-head.active .net-add,
  .system-net .net-head.active .net-admin,
  .system-net .net-head.active .net-settings,
  .system-net .net-head:focus-within .net-add,
  .system-net .net-head:focus-within .net-admin,
  .system-net .net-head:focus-within .net-settings {
    display: inline-flex;
  }
}

/* One themed colour for every header's name (#1433); a header's state is its dot. */
.name {
  flex: 1;
  color: var(--buffer-header);
  /* min-width: 0 lets the flex item shrink so the ellipsis engages. */
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
/* The list's own three colours: good / warn / bad are chosen for the chat's
   background, and the list can have another. */
.indicator {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--buffer-disconnected);
  flex: 0 0 auto;
}
.indicator.good {
  background: var(--buffer-connected);
}
.indicator.warn {
  background: var(--buffer-connecting);
}
.indicator.bad {
  background: var(--buffer-disconnected);
}

.channels {
  list-style: none;
  margin: 0;
  padding: 0;
}
.channels li {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-1) var(--space-5) var(--space-1) var(--space-9);
  cursor: pointer;
  border-left: 2px solid transparent;
  position: relative;
  user-select: none;
}
/* Tree guide: top-half vertical and horizontal arm, drawing └─. */
.channels li::before {
  content: '';
  position: absolute;
  left: var(--space-6);
  top: 0;
  height: 50%;
  width: 8px;
  border-left: 1px solid var(--buffer-border);
  border-bottom: 1px solid var(--buffer-border);
  pointer-events: none;
}
/* Bottom-half vertical when a sibling follows: turns └─ into ├─. */
.channels li:not(:last-child)::after {
  content: '';
  position: absolute;
  left: var(--space-6);
  top: 50%;
  bottom: 0;
  width: 0;
  border-left: 1px solid var(--buffer-border);
  pointer-events: none;
}
/* The last pinned row's spine continues through a following divider. */
.channels.pinned:has(+ .pin-divider) li:last-child::after {
  content: '';
  position: absolute;
  left: var(--space-6);
  top: 50%;
  bottom: 0;
  width: 0;
  border-left: 1px solid var(--buffer-border);
  pointer-events: none;
}
@media (hover: hover) {
  .channels li:hover {
    background: var(--buffer-selected-bg);
  }
}
.channels li.active {
  background: var(--buffer-selected-bg);
  border-left-color: var(--buffer-accent);
}
/* Later rules win, so the order is the precedence: muted, away DM peer,
   offline, then unread and highlight over all of them (#1433). */
.channels li :deep(.label) {
  color: var(--buffer-name);
}
.channels li.muted :deep(.label) {
  color: var(--buffer-muted);
}
/* The list's muted colour, not the chat's: the list can have its own background. */
.channels li.peer-away :deep(.label) {
  color: var(--buffer-muted);
}
/* The label alone, not the row: fading the row would fade its tree guides. */
.channels li.not-joined :deep(.label),
.channels li.peer-offline :deep(.label),
.channels li.dcc-closed :deep(.label) {
  color: var(--buffer-offline);
  font-style: italic;
}
.channels li.unread :deep(.label) {
  color: var(--buffer-unread);
}
.channels li.highlighted :deep(.label) {
  color: var(--buffer-highlight);
}
.buffer-list.unread-bold .channels li.unread :deep(.label),
.buffer-list.unread-bold .channels li.highlighted :deep(.label) {
  font-weight: 600;
}
:deep(.label) {
  flex: 1;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
:deep(.badge) {
  color: var(--buffer-accent);
  padding: 0 var(--space-1);
}
/* Drawn, not the ● character, whose size varies with the typeface
   (look.font.base). */
:deep(.badge.highlight) {
  width: 7px;
  height: 7px;
  padding: 0;
  margin: 0 var(--space-1);
  border-radius: 50%;
  background: var(--buffer-highlight);
  flex: 0 0 auto;
}
:deep(.badge.draft) {
  color: var(--buffer-muted);
}

/* Absolute so it overlays the badges rather than displacing them; the badge
   hides while the row is active or hovered (#411). */
.channels :deep(.row-actions) {
  position: absolute;
  right: var(--space-2);
  top: 50%;
  transform: translateY(-50%);
  padding: 0 var(--space-2);
  background: var(--buffer-selected-bg);
  border: none;
  color: var(--buffer-accent);
  cursor: pointer;
  font: inherit;
  line-height: 1;
  opacity: 0;
  /* While hidden, the overlay must not swallow taps on the row's right edge. */
  pointer-events: none;
}
.channels li.active :deep(.row-actions),
.channels :deep(.row-actions):focus-visible {
  opacity: 1;
  pointer-events: auto;
}
.channels li.active :deep(.badge) {
  visibility: hidden;
}
/* Hover devices only: touch would get a sticky-hover reveal. */
@media (hover: hover) {
  .channels li:hover :deep(.row-actions) {
    opacity: 1;
    pointer-events: auto;
  }
  .channels li:hover :deep(.badge) {
    visibility: hidden;
  }
  .channels :deep(.row-actions):hover {
    color: var(--buffer-header);
  }
}
@media (max-width: 768px) {
  .channels :deep(.row-actions) {
    display: none;
  }
}

/* Edit mode (#1658). touch-action: none on the grip, so a finger drags the row
   instead of scrolling the list. */
.edit-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-4);
  padding: var(--space-3) var(--space-5);
  border-bottom: 1px solid var(--border);
  color: var(--buffer-muted);
}
.edit-hint {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
}
.buffer-list :deep(.drag-grip) {
  display: flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  align-self: stretch;
  min-width: 48px;
  margin-inline-start: auto;
  margin-inline-end: calc(-1 * var(--space-5));
  color: var(--buffer-muted);
  cursor: grab;
  touch-action: none;
}
/* A category's menu stays while editing: it is the only route to Rename and
   Delete where there is no long press. */
.buffer-list.editing :deep(.row-actions),
.buffer-list.editing .net:not(.system-net) .net-action:not(.category-menu) {
  display: none;
}
.buffer-list.editing .net:not(.system-net) .net-actions {
  position: static;
  transform: none;
  margin: 0;
}
.buffer-list.editing .net:not(.system-net) .category-head .net-actions {
  opacity: 1;
  pointer-events: auto;
  align-self: stretch;
}
.buffer-list.editing .net:not(.system-net) .category-head .net-action.category-menu {
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: 48px;
}
/* Shown on touch only. Some touch screens report no coarse pointer, so a
   touch on the list also reveals it (.touch-seen). */
.system-net .net-edit {
  display: none;
}
.system-net .net-edit.touch-seen {
  display: inline-flex;
}
@media (any-pointer: coarse) {
  .system-net .net-edit {
    display: inline-flex;
  }
}

.empty {
  padding: var(--space-6);
  color: var(--buffer-muted);
  font-style: italic;
}
.empty-phone {
  display: none;
}
@media (max-width: 768px) {
  .empty-wide {
    display: none;
  }
  .empty-phone {
    display: inline;
  }
}

/* Between the pinned and auto-sorted sections; the tree spine runs through. */
.pin-divider {
  position: relative;
  height: 10px;
  pointer-events: none;
  /* Matches the channel rows' 2px accent border so the spines line up. */
  border-left: 2px solid transparent;
}
.pin-divider::before {
  content: '';
  position: absolute;
  left: var(--space-6);
  top: 0;
  bottom: 0;
  border-left: 1px solid var(--buffer-border);
}
.pin-divider::after {
  content: '';
  position: absolute;
  left: var(--space-6);
  right: var(--space-6);
  top: 50%;
  border-top: 1px solid var(--buffer-border);
}
/* The placeholder vuedraggable inserts during a drag. */
.drag-ghost {
  opacity: 0.4;
  background: var(--buffer-selected-bg);
}
</style>
