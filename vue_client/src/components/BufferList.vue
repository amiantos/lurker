<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<template>
  <div class="buffer-list-frame">
    <!-- LURKER: the system buffer (#355) as a proper fixed header — it does not
         scroll with the list (the list scrolls beneath it), matching the pinned
         sidebar footer. Corner controls: + adds a network, << collapses the
         sidebar; both always visible (not hover-gated). When the row itself has
         an unread/highlight badge the + yields the corner to it (the << stays);
         hovering brings the + back. -->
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

    <div class="buffer-list-scroll">
      <nav
        ref="scroller"
        class="buffer-list"
        :class="{ 'unread-bold': unreadBold }"
        @scroll="scheduleRecompute"
      >
        <!-- FRIENDS / FAVORITES: two kind-filtered views of the one global
             favorites list (queries vs channels). Rows are real buffers —
             presence dots, badges, menus all behave like any DM/channel row —
             shown here INSTEAD of their network group (dedupe, like the old
             FRIENDS section). Each section drag-reorders independently: the
             server floats the sent subset and keeps unmentioned favorites'
             relative order, so reordering Friends never scrambles Favorites. -->
        <div v-for="section in favoriteSections" :key="section.name" class="net">
          <!-- The header folds the section, as a category's does. -->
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
            :delay="200"
            :delay-on-touch-only="true"
            :touch-start-threshold="5"
            @start="dragging = true"
            @end="onFavoriteDragEnd(section.rows)"
          >
            <template #item="{ element: row }">
              <li
                :class="rowClasses(row.buf, row.networkId)"
                :title="sectionRowTitle(row)"
                @click="select(row.networkId, row.buf.target)"
                @contextmenu.prevent="onBufferContextMenu($event, row.buf)"
              >
                <span class="label"
                  >{{ labelFor(row.buf)
                  }}<span
                    v-if="duplicateFavoriteNames.has(row.buf.target.toLowerCase())"
                    class="net-hint"
                    >{{ networkAbbrevs.get(row.networkId) || row.networkName }}</span
                  ></span
                >
                <span
                  v-if="hasDraft(row.buf)"
                  class="badge draft"
                  title="unsent draft"
                  aria-label="unsent draft"
                  ><PencilIcon
                /></span>
                <span
                  v-if="row.buf.highlighted > 0 && showHighlightBadge"
                  class="badge highlight"
                  :title="`${row.buf.highlighted} highlight${row.buf.highlighted === 1 ? '' : 's'}`"
                ></span>
                <span v-if="displayCount(row.buf) > 0" class="badge">{{
                  unreadLabel(displayCount(row.buf))
                }}</span>
                <button
                  type="button"
                  class="row-actions"
                  title="Actions"
                  aria-label="Buffer actions"
                  @click.stop="onRowActionsClick($event, row.buf)"
                  @contextmenu.stop.prevent
                >
                  <EllipsisVerticalIcon />
                </button>
              </li>
            </template>
          </draggable>
        </div>

        <!-- Custom categories (#1531): named groups of buffers from any
             network, under FAVORITES and above the networks. A row here is
             shown INSTEAD of under its network, as a favorite's is. A category
             folds as a network does, and a folded one still lists its unread
             and highlighted rows and the one you are in. The headers drag to
             reorder the categories; the rows drag within their own category. -->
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
          :delay="200"
          :delay-on-touch-only="true"
          :touch-start-threshold="5"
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
              </div>
              <!-- One list for both states: folded, it holds only the rows a
                   folded category lists, and does not drag. -->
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
                :delay="200"
                :delay-on-touch-only="true"
                :touch-start-threshold="5"
                @start="dragging = true"
                @end="onCategoryRowsDragEnd(cat)"
              >
                <template #item="{ element: row }">
                  <li
                    :class="rowClasses(row.buf, row.networkId)"
                    :title="sectionRowTitle(row)"
                    @click="select(row.networkId, row.buf.target)"
                    @contextmenu.prevent="onBufferContextMenu($event, row.buf)"
                  >
                    <span class="label"
                      >{{ labelFor(row.buf)
                      }}<span
                        v-if="duplicateFavoriteNames.has(row.buf.target.toLowerCase())"
                        class="net-hint"
                        >{{ networkAbbrevs.get(row.networkId) || row.networkName }}</span
                      ></span
                    >
                    <span
                      v-if="hasDraft(row.buf)"
                      class="badge draft"
                      title="unsent draft"
                      aria-label="unsent draft"
                      ><PencilIcon
                    /></span>
                    <span
                      v-if="row.buf.highlighted > 0 && showHighlightBadge"
                      class="badge highlight"
                      :title="`${row.buf.highlighted} highlight${row.buf.highlighted === 1 ? '' : 's'}`"
                    ></span>
                    <span v-if="displayCount(row.buf) > 0" class="badge">{{
                      unreadLabel(displayCount(row.buf))
                    }}</span>
                    <button
                      type="button"
                      class="row-actions"
                      title="Actions"
                      aria-label="Buffer actions"
                      @click.stop="onRowActionsClick($event, row.buf)"
                      @contextmenu.stop.prevent
                    >
                      <EllipsisVerticalIcon />
                    </button>
                  </li>
                </template>
              </draggable>
            </div>
          </template>
        </draggable>

        <!-- The networks. Their headers drag to reorder them (#1629), as the
             categories' do; the order is the one /network move writes. -->
        <draggable
          :list="networkViews"
          item-key="id"
          tag="div"
          class="networks"
          handle=".net-head"
          :group="{ name: 'networks', pull: false, put: false }"
          :animation="120"
          ghost-class="drag-ghost"
          :delay="200"
          :delay-on-touch-only="true"
          :touch-start-threshold="5"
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
              </div>

              <!-- Touch delay (200ms, touch-only) so a quick swipe over the pinned
                 section scrolls the channel list instead of starting a reorder.
                 Press-and-hold still initiates drag — the iOS/Discord/Slack
                 reorder convention. touchStartThreshold cancels the pending drag
                 if the finger moves more than 5px during the delay, so scroll
                 intent is recognised early. Desktop mouse drag stays instant. -->
              <draggable
                v-if="isNetOpen(net.id) && (pinnedBufsByNet[net.id] || []).length"
                :list="pinnedBufsByNet[net.id]"
                item-key="target"
                tag="ul"
                class="channels pinned"
                :animation="120"
                ghost-class="drag-ghost"
                :delay="200"
                :delay-on-touch-only="true"
                :touch-start-threshold="5"
                @start="dragging = true"
                @end="onPinDragEnd(net.id)"
              >
                <template #item="{ element: buf }">
                  <li
                    :class="rowClasses(buf, net.id)"
                    :title="dmTitle(buf)"
                    @click="select(net.id, buf.target)"
                    @contextmenu.prevent="onBufferContextMenu($event, buf)"
                  >
                    <span class="label">{{ labelFor(buf) }}</span>
                    <span
                      v-if="hasDraft(buf)"
                      class="badge draft"
                      title="unsent draft"
                      aria-label="unsent draft"
                      ><PencilIcon
                    /></span>
                    <span
                      v-if="buf.highlighted > 0 && showHighlightBadge"
                      class="badge highlight"
                      :title="`${buf.highlighted} highlight${buf.highlighted === 1 ? '' : 's'}`"
                    ></span>
                    <span v-if="displayCount(buf) > 0" class="badge">{{
                      unreadLabel(displayCount(buf))
                    }}</span>
                    <button
                      v-if="!isServerBuffer(buf)"
                      type="button"
                      class="row-actions"
                      title="Actions"
                      aria-label="Buffer actions"
                      @click.stop="onRowActionsClick($event, buf)"
                      @contextmenu.stop.prevent
                    >
                      <EllipsisVerticalIcon />
                    </button>
                  </li>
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
                   highlighted rows, and the one you are in. -->
              <ul v-if="plainRows(net.id).length" class="channels">
                <li
                  v-for="buf in plainRows(net.id)"
                  :key="buf.target"
                  :class="rowClasses(buf, net.id)"
                  :title="dmTitle(buf)"
                  @click="select(net.id, buf.target)"
                  @contextmenu.prevent="onBufferContextMenu($event, buf)"
                >
                  <span class="label">{{ labelFor(buf) }}</span>
                  <span
                    v-if="hasDraft(buf)"
                    class="badge draft"
                    title="unsent draft"
                    aria-label="unsent draft"
                    ><PencilIcon
                  /></span>
                  <span
                    v-if="buf.highlighted > 0 && showHighlightBadge"
                    class="badge highlight"
                    :title="`${buf.highlighted} highlight${buf.highlighted === 1 ? '' : 's'}`"
                  ></span>
                  <span v-if="displayCount(buf) > 0" class="badge">{{
                    unreadLabel(displayCount(buf))
                  }}</span>
                  <button
                    v-if="!isServerBuffer(buf)"
                    type="button"
                    class="row-actions"
                    title="Actions"
                    aria-label="Buffer actions"
                    @click.stop="onRowActionsClick($event, buf)"
                    @contextmenu.stop.prevent
                  >
                    <EllipsisVerticalIcon />
                  </button>
                </li>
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
import { useNetworksStore, type Network, type PeerPresenceEntry } from '../stores/networks.js';
import { useBuffersStore, type Buffer } from '../stores/buffers.js';
import { SYSTEM_KEY } from '../lib/virtualBuffers.js';
import { connected as lurkerConnected } from '../composables/useSocket.js';
import { useDraftStore } from '../stores/drafts.js';
import { usePinsStore } from '../stores/pins.js';
import { useFavoritesStore, type FavoriteEntry } from '../stores/favorites.js';
import { useCategoriesStore } from '../stores/categories.js';
import { useToastsStore } from '../stores/toasts.js';
import { useContextMenu, type ContextMenuItem } from '../composables/useContextMenu.js';
import { useIgnoresStore } from '../stores/ignores.js';
import { useSettingsStore } from '../stores/settings.js';
import { useDisplayNames } from '../composables/useDisplayNames.js';
import { useAuthStore } from '../stores/auth.js';
import { useBufferActions } from '../composables/useBufferActions.js';
import { useNetworkActions } from '../composables/useNetworkActions.js';
import { useNetworkEditor } from '../composables/useNetworkEditor.js';
import { useJoinChannelModal } from '../composables/useJoinChannelModal.js';
import { unreadLabel } from '../utils/unreadLabel.js';
import {
  isPeerOffline as derivePeerOffline,
  isPeerAway as derivePeerAway,
} from '../utils/peerPresence.js';
import { dccChatPeer, isChannelTarget, isDccChatTarget } from '../../../shared/channels.js';
import { bufferSortKey } from '../utils/bufferOrder.js';
import { closedNetworkRows, listedWhenFolded } from '../utils/networkFold.js';
import { hidesMutedRow } from '../utils/mutedRows.js';
import {
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronsLeftIcon,
  EllipsisVerticalIcon,
  PencilIcon,
  PencilLineIcon,
  PlusIcon,
  SettingsIcon,
  ShieldCogIcon,
  TrashIcon,
} from '@lucide/vue';

const networks = useNetworksStore();
const buffers = useBuffersStore();
const drafts = useDraftStore();
const pins = usePinsStore();
const favorites = useFavoritesStore();
const categories = useCategoriesStore();
const toasts = useToastsStore();
const contextMenu = useContextMenu();
const ignores = useIgnoresStore();
const settings = useSettingsStore();
const displayNames = useDisplayNames();
const auth = useAuthStore();
const bufferActions = useBufferActions();
const networkActions = useNetworkActions();
const networkEditor = useNetworkEditor();
const joinChannelModal = useJoinChannelModal();
const router = useRouter();

// The + in the LURKER header opens the add-network editor (the button moved off
// the sidebar footer — #411). The modal itself is rendered by the chat shell
// (Desktop/MobileChat), which already watches networkEditor.isOpen.
function openAddNetwork(): void {
  networkEditor.open();
}

// The LURKER header's sliders is the app-scoped "settings" affordance — the
// system buffer's scope is the whole app, so its settings are the global ones
// (#411). Moved here off the sidebar footer; the collapsed rail keeps its own
// copy since this header is unmounted while collapsed (see DesktopChat).
function openSettings(): void {
  router.push('/settings').catch((err) => console.error('[BufferList] open settings failed', err));
}

// The shield next to the gear opens the dedicated admin panel. Admin-only: it's
// the sole entry to instance administration, which no longer lives in Settings.
const showAdminEntry = computed(() => auth.isAdmin);
function openAdmin(): void {
  router.push('/admin').catch((err) => console.error('[BufferList] open admin failed', err));
}

function isNetworkConnected(net: Network): boolean {
  return networks.states[net.id]?.state === 'connected';
}

// LURKER system buffer (#355): a real top-of-list row. Its status light tracks
// the Lurker connection; its unread badge is server-computed (notable lines
// only). selectSystem routes through activate() so the read-state lifecycle runs.
const isSystemActive = computed(() => networks.activeKey === SYSTEM_KEY);
const systemBuf = computed(() => buffers.byKey(SYSTEM_KEY));
const systemUnread = computed(() =>
  countFor(systemBuf.value?.unread || 0, systemBuf.value?.highlighted || 0),
);
const systemHighlights = computed(() => systemBuf.value?.highlighted || 0);
function selectSystem(): void {
  buffers.activate(null, SYSTEM_KEY);
}
// The LURKER header's corner control collapses the channel list. (Settings
// moved to the sidebar footer; the expand control returns to the top of the
// collapsed rail — see DesktopChat.)
function collapseSidebar(): void {
  settings.setValue('look.layout.show_channel_list', false);
}

// Buffer-list display settings — feed both the row CSS (bold gate) and the
// badge logic. `unread_display` picks between four modes:
//   full       → highlight ● + total unread count (default, current behavior)
//   highlights → highlight ● + highlight-only count (hides noisy totals)
//   badge      → highlight ● only, no numbers
//   off        → nothing — row color/weight is the only cue
const unreadBold = computed(() => !!settings.effective('look.buffer_list.unread_bold'));
const unreadDisplay = computed(() => String(settings.effective('look.buffer_list.unread_display')));
const showHighlightBadge = computed(() => unreadDisplay.value !== 'off');
function countFor(unread: number, highlights: number): number {
  if (unreadDisplay.value === 'full') return unread;
  if (unreadDisplay.value === 'highlights') return highlights;
  return 0;
}

// A muted buffer drops the plain-unread signal from the buffer list: a "full"
// count downgrades to highlights-only so ordinary traffic stops incrementing
// the badge, and the `unread` row class (color + bold + off-screen arrow) is
// withheld below. Highlights pass through untouched — they still color the row
// and show the ● per the global display mode, which is the whole point of
// muting a busy-but-followed room. Mute is now an ignore rule carrying NOUNREAD
// (issue #359): channel, DM, or a network-wide rule that covers every child.
// A DM's `highlighted` normally equals its unread (every DM line is a mention),
// which would make this downgrade a no-op — so the server withholds that
// promotion for a muted DM and reports real highlight matches only (#1192).
function isChannelMuted(buf: Buffer | null): boolean {
  return !!buf && buf.networkId != null && ignores.bufferMutesUnread(buf.networkId, buf.target);
}
function displayCount(buf: Buffer): number {
  const mode =
    isChannelMuted(buf) && unreadDisplay.value === 'full' ? 'highlights' : unreadDisplay.value;
  if (mode === 'full') return buf.unread;
  if (mode === 'highlights') return buf.highlighted;
  return 0;
}

// Per-network local mirror of the pinned buffer list, kept as concrete buffer
// objects so vuedraggable can render them directly. We mutate the inner arrays
// (splice) rather than replace them so vuedraggable's bound array reference
// stays stable across syncs.
const pinnedBufsByNet = reactive<Record<number, Buffer[]>>({});
const dragging = ref(false);

function isServerBuffer(buf: Buffer): boolean {
  return buf.target.startsWith(':server:');
}

function isDmBuffer(buf: Buffer): boolean {
  return !isServerBuffer(buf) && !isChannelTarget(buf.target);
}

function serverTarget(networkId: number): string {
  return `:server:${networkId}`;
}

function serverBuf(networkId: number): Buffer | null {
  return buffers.byKey(`${networkId}::${serverTarget(networkId)}`);
}

function serverUnread(networkId: number): number {
  return serverBuf(networkId)?.unread || 0;
}

function serverHighlights(networkId: number): number {
  return serverBuf(networkId)?.highlighted || 0;
}

function hasDraft(buf: Buffer): boolean {
  return buf.networkId != null && drafts.hasDraft(buf.networkId, buf.target);
}

function labelFor(buf: Buffer): string {
  // A DM row prints the peer's display name when they set one (#607); the
  // row's key and sort stay on the target.
  if (isDmBuffer(buf) && buf.networkId != null) {
    return displayNames.labelFor(buf.networkId, buf.target);
  }
  return buf.target;
}

function bufferOrder(buf: Buffer): number {
  if (isChannelTarget(buf.target)) return 0;
  return 1;
}

// Strip leading sigils so ##anime sorts next to #anime, not before #aardvark
// (raw localeCompare would weight every leading '#' as sort-significant).
//
// ⚠⚠ This is the RENDERED sidebar's key, and `bufferOrder.ts`'s `bufferSortKey` is the one
// keyboard nav and the quick switcher use — whose docblock promises they "walk the same order
// the user sees in the sidebar". Two implementations of one rule: they must be changed together
// or the promise quietly breaks, which is exactly what happened when only one of them learned
// about `&`/`+`/`!` (#724). Delegated rather than re-implemented so there is nothing to keep in
// sync next time.
const sortKey = bufferSortKey;

// A favorited buffer renders in its FRIENDS/FAVORITES section instead of its
// network group (dedupe, matching the old FRIENDS behavior) — filtered from
// both the unpinned list and the pinned mirror below.
// The same goes for a buffer filed in a custom category (#1531).
function isFavoriteBuf(b: Buffer): boolean {
  if (b.networkId == null) return false;
  const key = `${b.networkId}::${b.target.toLowerCase()}`;
  return favorites.favoriteKeys.has(key) || categories.memberKeys.has(key);
}

// "Hide Muted Channels" (#1034), a per-network switch in the network's menu.
// Only ever asked of unpinned, unfavorited rows; see utils/mutedRows.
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

// Every buffer, grouped by its network: one pass over the store for all the
// networks, where a filter per network read every buffer once for each.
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

// A network's unpinned rows, in sidebar order, before "Hide Muted Channels"
// has its say. Reads only what places a row (its name, the pins, the
// favorites and categories), never its unread state: a line arriving somewhere
// leaves this as it is, and the render reads the lists it already has (#1619).
// It used to be built afresh, filter and sort, three times per network on
// every render.
const placedUnpinnedByNet = computed(() => {
  const out = new Map<number, Buffer[]>();
  for (const net of networks.networks) {
    const pinnedSet = new Set(pins.forNetwork(net.id));
    const rows = (buffersByNet.value.get(net.id) ?? [])
      .filter((b) => !isServerBuffer(b) && !pinnedSet.has(b.target) && !isFavoriteBuf(b))
      .map((buf) => ({ buf, order: bufferOrder(buf), key: sortKey(buf.target) }))
      .toSorted((a, b) => a.order - b.order || a.key.localeCompare(b.key))
      .map((r) => r.buf);
    out.set(net.id, rows);
  }
  return out;
});

// The same once "Hide Muted Channels" has: only a network with the switch on
// is filtered, and only its rows' mute, highlight and active state are read.
const unpinnedByNet = computed(() => {
  const out = new Map<number, Buffer[]>();
  for (const net of networks.networks) {
    const rows = placedUnpinnedByNet.value.get(net.id) ?? NO_ROWS;
    out.set(net.id, net.hide_muted ? rows.filter((b) => !isHiddenMuted(net.id, b)) : rows);
  }
  return out;
});
function unpinnedBufs(networkId: number): Buffer[] {
  return unpinnedByNet.value.get(networkId) ?? NO_ROWS;
}

// Folding networks (#1432), by hand per network: a network is open or folded
// as its chevron left it. See utils/networkFold for what a folded one lists.
function isNetOpen(networkId: number): boolean {
  return !networks.isFolded(networkId);
}
// The chevron.
function toggleFold(net: Network): void {
  networks.setCollapsed(net.id, isNetOpen(net.id));
}
// The header's buttons show while anything in it has focus, and unlike its
// neighbours this one opens nothing to take the focus away. So a mouse click
// gives it up, or the buttons would stay after the pointer left. A keyboard
// press (detail 0) keeps it, to press again.
function onFoldClick(net: Network, e: MouseEvent): void {
  toggleFold(net);
  if (e.detail > 0) (e.currentTarget as HTMLElement | null)?.blur();
}
// What each closed network shows, by network id. Absent = open.
const closedRows = computed(() => {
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
  return out;
});
// The rows of the plain (undraggable) list under a network's header.
function plainRows(networkId: number): Buffer[] {
  return closedRows.value.get(networkId) ?? unpinnedBufs(networkId);
}
// The header's count: the server buffer's own.
function netHeadCount(networkId: number): number {
  return countFor(serverUnread(networkId), serverHighlights(networkId));
}

// Mirror pins.byNetwork into a local reactive map of concrete buffer objects.
// Pinned targets without a matching open buffer (e.g. closed/parted, pin row
// persists on the server) are filtered out so we don't render empty rows.
function syncPinned(): void {
  if (dragging.value) return;
  for (const net of networks.networks) {
    const targets = pins.forNetwork(net.id);
    const bufByTarget = new Map<string, Buffer>();
    for (const b of buffersByNet.value.get(net.id) ?? []) bufByTarget.set(b.target, b);
    const list = targets
      .map((t) => bufByTarget.get(t))
      .filter((b): b is Buffer => !!b && !isFavoriteBuf(b));
    if (!pinnedBufsByNet[net.id]) {
      pinnedBufsByNet[net.id] = list;
    } else {
      const arr = pinnedBufsByNet[net.id];
      arr.splice(0, arr.length, ...list);
    }
  }
  // Drop entries for networks that no longer exist.
  const live = new Set(networks.networks.map((n) => n.id));
  for (const k of Object.keys(pinnedBufsByNet)) {
    if (!live.has(Number(k))) delete pinnedBufsByNet[Number(k)];
  }
}

// Only re-sync when something structurally relevant changes — pin order, the
// set of networks, the set of buffer keys, or the favorites the mirror
// filters out (so favoriting a pinned buffer doesn't leave a stale duplicate
// row in the pinned section). Per-buffer state churn (unread counts, member
// list, messages) doesn't affect which buffers belong in the pinned list and
// shouldn't re-walk this whole map on every keystroke.
watch(
  () => [
    pins.byNetwork,
    networks.networks.map((n) => n.id),
    Object.keys(buffers.buffers),
    favorites.entries,
    categories.categories,
  ],
  syncPinned,
  { deep: true, immediate: true },
);

function onPinDragEnd(networkId: number): void {
  dragging.value = false;
  const list = pinnedBufsByNet[networkId] || [];
  pins.reorder(
    networkId,
    list.map((b) => b.target),
  );
  // Both mirrors share the one `dragging` guard, so a favorites echo that
  // landed mid-drag was skipped with nothing left to re-fire its watch —
  // catch the OTHER mirror up now that the guard is down. Deliberately NOT
  // this mirror: the store still holds the pre-echo order, and re-splicing
  // from it would snap the row the user just dropped back to its old slot
  // for a round-trip (and corrupt a quick second drag). The pins-changed
  // echo re-syncs it authoritatively.
  catchUpAfterDrag('pins');
}

// The FRIENDS/FAVORITES sections: the global favorites list resolved to
// concrete buffers and split by kind. Mirrored into stable reactive arrays
// (the syncPinned pattern) so vuedraggable's array refs survive re-syncs;
// entries whose buffer hasn't materialized yet (favorites-changed can outrun
// hydration) are skipped and picked up when the buffer lands.
interface FavoriteRow {
  key: string;
  bufferId: number;
  // The entry's network id, numeric by construction (only real IRC buffers
  // are favoritable) — the template needs it non-null where Buffer.networkId
  // is nullable for the app-scoped system buffer.
  networkId: number;
  networkName: string;
  buf: Buffer;
}

// Section rows are cross-network, so two favorites can share a name (#lurker
// on two networks) and be otherwise pixel-identical. The network hint renders
// ONLY for those collisions — when every name is unique it says nothing the
// row doesn't, and the tooltip still names the network for everyone.
const duplicateFavoriteNames = computed(() => {
  const counts = new Map<string, number>();
  // Across FRIENDS, FAVORITES and every category: they are one stretch of
  // cross-network rows, and a name is ambiguous anywhere in it.
  const categoryRows = categoryViews.flatMap((c) => c.rows);
  for (const r of [...friendRows, ...favoriteChannelRows, ...categoryRows]) {
    const k = r.buf.target.toLowerCase();
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  return new Set([...counts].filter(([, n]) => n > 1).map(([k]) => k));
});

// The hint text itself: the shortest prefix of the network name that is
// unique among the user's networks ('l' for libera next to mansionNET, but
// 'li'/'lu' when libera and lurkernet coexist) — a full name next to a nick
// read as clutter at every length we tried. Tooltip carries the full name.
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

function sectionRowTitle(row: FavoriteRow): string {
  const presence = dmTitle(row.buf);
  return presence ? `${presence} — ${row.networkName}` : `${row.buf.target} — ${row.networkName}`;
}
const friendRows = reactive<FavoriteRow[]>([]);
const favoriteChannelRows = reactive<FavoriteRow[]>([]);
// Only non-empty sections render — an empty `.net` div still carries padding
// and the `.net + .net` separator, which would stack dead chrome above the
// first network for everyone with no favorites (the default state).
// `shown` is what the section lists: the mirror's own array when open (the
// one a drag reorders); folded, what a folded network would list.
const favoriteSections = computed(() =>
  (
    [
      { id: 'friends', name: 'FRIENDS', rows: friendRows },
      { id: 'favorites', name: 'FAVORITES', rows: favoriteChannelRows },
    ] as const
  )
    .filter((s) => s.rows.length > 0)
    .map((s) => {
      const collapsed = categories.sectionCollapsed[s.id];
      return { ...s, collapsed, shown: collapsed ? s.rows.filter(listedFolded) : s.rows };
    }),
);

// A section's entries as rows: each resolved to its buffer, the ones whose
// buffer hasn't arrived left out.
function toRows(entries: FavoriteEntry[]): FavoriteRow[] {
  return entries.flatMap((e) => {
    const buf = buffers.findByTarget(e.networkId, e.target);
    return buf
      ? [
          {
            key: `${e.networkId}::${buf.target}`,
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

watch(() => [favorites.entries, Object.keys(buffers.buffers)], syncFavorites, {
  deep: true,
  immediate: true,
});

// The networks, mirrored for their drag (#1629): vuedraggable reorders this
// array in place, and the store's is replaced whole by each answer. The
// mirror holds still during a drag and while a dropped order is on its way
// up: synced from the store then, the header would jump back for a round trip.
const networkViews = reactive<Network[]>([]);
let networkReorders = 0;
function syncNetworks(): void {
  if (dragging.value || networkReorders > 0) return;
  networkViews.splice(0, networkViews.length, ...networks.networks);
}
// The list's own identity and its members': a network's fields are read
// live through the same objects.
watch(() => [...networks.networks], syncNetworks, { immediate: true });

// The order a drag began with. Whether the drop moved anything is read
// against this and not the store, which another device may reorder mid-drag:
// a header put back where it was must not send the old order over theirs.
let networkDragFrom: number[] = [];
function onNetworkDragStart(): void {
  dragging.value = true;
  networkDragFrom = networkViews.map((n) => n.id);
}

// A network's header was dropped. The whole order goes up; a set that no
// longer matches (a network added or deleted elsewhere mid-drag) is refused
// with the true list, which the store takes and this mirror follows.
async function onNetworkDragEnd(): Promise<void> {
  dragging.value = false;
  const ids = networkViews.map((n) => n.id);
  const moved = ids.some((id, i) => id !== networkDragFrom[i]);
  catchUpAfterDrag('networks');
  if (!moved) {
    // Nothing to send; take whatever the store learned during the drag.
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

// The custom categories (#1531), mirrored the same way: one stable array of
// category views, each holding a stable array of rows, so vuedraggable's
// references survive a re-sync. A view is matched to its category by id.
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

watch(() => [categories.categories, Object.keys(buffers.buffers)], syncCategories, {
  deep: true,
  immediate: true,
});

// Whether a folded section or category still lists this row.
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

// What a category lists: every row when open; folded, what a folded network
// would (utils/networkFold). The open list is the mirror's own array, which
// is the one a drag reorders.
const foldedCategoryRows = computed(() => {
  const out = new Map<number, FavoriteRow[]>();
  for (const cat of categoryViews) {
    if (!cat.collapsed) continue;
    out.set(cat.id, cat.rows.filter(listedFolded));
  }
  return out;
});
function shownCategoryRows(cat: CategoryView): FavoriteRow[] {
  return foldedCategoryRows.value.get(cat.id) ?? cat.rows;
}

function toggleCategoryFold(cat: CategoryView): void {
  categories.setCollapsed(cat.id, !cat.collapsed);
}
// As a network's chevron: a mouse click gives the focus up (see onFoldClick).
function onCategoryFoldClick(cat: CategoryView, e: MouseEvent): void {
  toggleCategoryFold(cat);
  if (e.detail > 0) (e.currentTarget as HTMLElement | null)?.blur();
}

// A category's own menu. Built when it opens, so each row acts on the
// category as it is then.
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

// A header was dropped: the mirror is in its new order. The whole set goes
// up; anything stale (a category made or deleted elsewhere mid-drag) fails
// the server's set check and its echo puts this list right.
function onCategoryDragEnd(): void {
  dragging.value = false;
  categories.reorder(categoryViews.map((c) => c.id));
  catchUpAfterDrag('categories');
}

// A row was dropped within its category. The full order of the category goes
// up: the dragged rows in their new order, in the slots they held, with any
// entry this tab has no buffer for yet left where it was (the reasoning in
// onFavoriteDragEnd).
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

// The mirrors share the one `dragging` guard, so an echo that landed mid-drag
// was skipped by all of them. Once a drag ends, catch up every mirror but the
// one just dragged: that one keeps its dropped order until its own echo, and
// re-splicing it from the store would snap the row back for a round trip.
function catchUpAfterDrag(dragged: 'pins' | 'favorites' | 'categories' | 'networks'): void {
  if (dragged !== 'pins') syncPinned();
  if (dragged !== 'favorites') syncFavorites();
  if (dragged !== 'categories') syncCategories();
  if (dragged !== 'networks') syncNetworks();
  // And measure the unread bars again once the drop has settled: the rows
  // slide into place (`animation`), and only their final spot counts.
  setTimeout(scheduleRecompute, 200);
}

function onFavoriteDragEnd(rows: FavoriteRow[]): void {
  dragging.value = false;
  // Send the FULL global order, not just this section's rows: the store's
  // entry order with the dragged section's ids permuted in place. A
  // section-only subset would float those ids to the front — silently and
  // globally demoting any favorite this tab has no materialized buffer for
  // yet (favorites-changed can outrun hydration) and every entry of the
  // OTHER section that sorted ahead. Full-list reorder moves exactly what
  // the user moved.
  // The store can have moved under a frozen mirror (an echo landing
  // mid-drag): drop dragged rows the store no longer knows, so the slot
  // count always matches and the permutation can't misalign. Anything still
  // stale after that is caught by the server's set check → authoritative echo.
  const known = new Set(favorites.entries.map((e) => e.bufferId));
  const dragged = rows.filter((r) => known.has(r.bufferId));
  const draggedIds = new Set(dragged.map((r) => r.bufferId));
  let i = 0;
  const full = favorites.entries.map((e) =>
    draggedIds.has(e.bufferId) ? dragged[i++].bufferId : e.bufferId,
  );
  favorites.reorder(full);
  // Catch the pins mirror up on any echo skipped mid-drag (see onPinDragEnd);
  // this mirror keeps its dropped order until the favorites-changed echo.
  catchUpAfterDrag('favorites');
}

function onBufferContextMenu(e: MouseEvent, buf: Buffer): void {
  bufferActions.openMenuFor(buf, e.clientX, e.clientY);
}

// The per-row kebab (channel/DM rows) — opens the buffer's context menu anchored
// to the button, the same menu a right-click on the row gives.
function onRowActionsClick(e: MouseEvent, buf: Buffer): void {
  bufferActions.openMenuFromButton(buf, e.currentTarget as Element);
}

function rowClasses(buf: Buffer, networkId: number): Record<string, boolean> {
  const muted = isChannelMuted(buf);
  return {
    active: isActive(networkId, buf.target),
    // Muted channels withhold the plain-unread cue (color/bold/edge arrow all
    // key off this class). `highlighted` is left untouched so mentions still
    // light the row up in the highlight color.
    unread: buf.unread > 0 && !muted,
    highlighted: buf.highlighted > 0,
    // The resting states (#1433), each with a colour of its own.
    muted,
    'not-joined': isUnjoined(buf, networkId),
    'peer-away': isPeerAway(buf),
    'peer-offline': isPeerOffline(buf),
    'dcc-closed': isDccChatClosed(buf),
  };
}

// A click on a network's header opens its server buffer. A folded network
// stays folded: the chevron is what opens it.
function selectNetHead(net: Network): void {
  select(net.id, serverTarget(net.id));
}

function select(networkId: number, target: string): void {
  buffers.activate(networkId, target);
}

function isActive(networkId: number, target: string): boolean {
  return networks.activeKey === `${networkId}::${target}`;
}

function stateClass(networkId: number): string {
  const s = networks.states[networkId]?.state;
  if (s === 'connected') return 'good';
  if (s === 'connecting' || s === 'reconnecting') return 'warn';
  return 'bad';
}

// Channels render dimmed when we're either explicitly parted (joined=false)
// or when the network itself isn't connected — in both cases the buffer is
// just a history view, not a live channel. DMs and server buffers have no
// "joined" concept and are never dimmed by this rule.
function isUnjoined(buf: Buffer, networkId: number): boolean {
  if (!isChannelTarget(buf.target)) return false;
  if (buf.joined === false) return true;
  return networks.states[networkId]?.state !== 'connected';
}

function peerOf(buf: Buffer): PeerPresenceEntry | null {
  if (buf.networkId == null) return null;
  return networks.peerFor(buf.networkId, buf.target);
}
function isPeerOffline(buf: Buffer): boolean {
  return isDmBuffer(buf) && derivePeerOffline(peerOf(buf));
}
function isPeerAway(buf: Buffer): boolean {
  return isDmBuffer(buf) && derivePeerAway(peerOf(buf));
}
// A `=nick` DCC chat with no live session: a history view, like a parted
// channel. By the session alone, not the IRC link, which the chat does not
// need. Only once the snapshot has said which chats are live: an unset list
// is not an empty one.
function isDccChatClosed(buf: Buffer): boolean {
  if (buf.networkId == null || !isDccChatTarget(buf.target)) return false;
  if (!networks.states[buf.networkId]?.dccChats) return false;
  return !networks.isDccChatLive(buf.networkId, buf.target);
}
function dmTitle(buf: Buffer): string | undefined {
  if (isDccChatClosed(buf)) return `DCC chat with ${dccChatPeer(buf.target)} is not connected`;
  if (!isDmBuffer(buf)) return undefined;
  if (isPeerOffline(buf)) return `${buf.target} is offline`;
  if (isPeerAway(buf)) return `${buf.target} is away`;
  return undefined;
}

// The network header doubles as the server buffer's row, so it carries the
// same unread/highlighted hooks the channel rows do — both the styling and
// the out-of-view detection below treat it as just another unread row.
function netHeadClasses(networkId: number): Record<string, boolean> {
  return {
    active: isActive(networkId, serverTarget(networkId)),
    unread: serverUnread(networkId) > 0,
    highlighted: serverHighlights(networkId) > 0,
  };
}

// ── Out-of-view unread indicator ───────────────────────────────────────────
// When unread buffers are scrolled past the top or bottom edge of the list, a
// thin accent bar appears at that edge (IRCCloud-style). Detection walks the
// rendered unread rows and compares each against the scroller's viewport box.
const scroller = ref<HTMLElement | null>(null);
const unreadAbove = ref(false);
const unreadBelow = ref(false);
const highlightAbove = ref(false);
const highlightBelow = ref(false);

// A row counts as out of view only when it's *fully* past an edge — a
// partially visible unread row is considered seen and raises no bar. The bar
// takes the highlight colour when any of the off-screen unread rows that way
// is a highlight, mirroring the row label colours.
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

// Coalesce the scroll / resize / re-render triggers into one measure per
// frame — getBoundingClientRect forces layout, so we don't want it per event.
let rafId = 0;
function scheduleRecompute(): void {
  if (rafId) return;
  rafId = requestAnimationFrame(() => {
    rafId = 0;
    recomputeEdges();
  });
}

// Bring the unread row nearest the clicked edge into view; repeated clicks
// then walk through the rest.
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

// Keep a "scrolloff" zone of context around the active buffer when it changes
// from outside the list — Alt+arrow, quick switcher, jump-to-message, etc. Like
// vim's `scrolloff` or weechat's buffer list, we keep SCROLLOFF_ROWS buffers of
// context visible both above and below the active row — a symmetric margin, no
// notion of travel direction — so single-step nav always previews what's coming
// instead of jamming the selection flush against an edge.
//
// We compute the target scrollTop explicitly rather than leaning on
// scrollIntoView({ block: 'nearest' }) + a CSS scroll-margin (the old #182
// approach). `nearest` only ever buys the minimum scroll on the leading edge,
// and with smooth behavior a burst of Alt+arrow presses keeps cancelling the
// in-flight animation and recomputing from a position where the row is still at
// the edge — so the look-ahead collapsed to ~1 row (#388). A one-shot scrollTo
// to a measured target is immune to that, and reading the live row height keeps
// the zone honest across the 14px desktop / 16px mobile (≤768px) font sizes.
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
  // The LURKER row now lives in a fixed header *outside* this scroller (#411), so
  // the scroller's own top is the usable top of the viewport — no sticky-header
  // inset to subtract anymore. The system buffer's header can never be `.active`
  // inside `sc` (it isn't a descendant), so the query above returns null for it
  // and we've already bailed; no special-case needed here.
  const topEdge = scRect.top;
  const bottomEdge = scRect.bottom;
  // Never demand more room than centering would, so a viewport too short for the
  // full zone degrades to "centered" instead of fighting between the two edges.
  const margin = Math.min(SCROLLOFF_ROWS * rowH, Math.max(0, (bottomEdge - topEdge - rowH) / 2));
  let delta = 0;
  if (elRect.top < topEdge + margin) {
    delta = elRect.top - (topEdge + margin); // negative → scroll up
  } else if (elRect.bottom > bottomEdge - margin) {
    delta = elRect.bottom - (bottomEdge - margin); // positive → scroll down
  }
  // Already comfortably inside the zone — don't jitter the list on a click or a
  // same-row reactivation. The browser clamps the target to the scroll range.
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
    // Wrap the async call so the watcher gets a sync callback — Vue doesn't
    // await the returned Promise either way, and explicit catch keeps any
    // future rejection from becoming an unhandled rejection.
    ensureActiveVisible().catch((err) => console.error('[BufferList] scroll active failed', err));
  },
);

let resizeObserver: ResizeObserver | null = null;
let rowObserver: MutationObserver | null = null;
onMounted(() => {
  // Cold-mount path: when the sidebar re-expands or the page first loads,
  // bring the previously-selected buffer into its scrolloff zone without
  // animation. First back to where the list was left: the phone's list has no
  // selected buffer to find (#1527), and is mounted afresh on every return.
  void (async () => {
    await nextTick();
    if (scroller.value && leftAtScrollTop > 0) scroller.value.scrollTop = leftAtScrollTop;
    scrollActiveIntoZone('auto');
  })();
  // Guard like MessageList does: ResizeObserver is missing in some SSR/test
  // contexts.
  if (typeof ResizeObserver !== 'undefined' && scroller.value) {
    resizeObserver = new ResizeObserver(scheduleRecompute);
    resizeObserver.observe(scroller.value);
  }
  // The rows changing is the cue to remeasure which unread ones are off
  // screen. Watched in the DOM and not by onUpdated: the sections, categories
  // and networks render inside draggable lists, whose rows re-render without
  // this component updating. The bars themselves sit outside the scroller, so
  // what recomputeEdges writes can't come back round.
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
/* The frame is the component root: a column of [fixed LURKER header] + [scroll
   region]. The header never scrolls (#411); the scroll region holds the
   scrollable nav plus the absolutely-pinned out-of-view unread bars. */
.buffer-list-frame {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
/* Positioned wrapper so the out-of-view unread bars pin to the top/bottom of the
   scroll viewport (below the fixed header), not the whole frame. */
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
  /* No top padding: the first network group sits flush under the fixed LURKER
     header so it lines up with the topic bar across the sidebar boundary. */
  padding: 0 0 var(--space-2);
}
/* IRCCloud-style affordance: a thin accent bar pinned to the top or bottom
   edge of the list when unread buffers are scrolled out of view that way.
   Clicking it scrolls the nearest off-screen unread buffer into view.
   The visible bar is drawn by a 3px ::before stripe — the surrounding
   button is taller (and transparent) purely to give the affordance an
   easy-to-click/tap hit area without making the visual any thicker. */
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
/* The global `button:hover` paints `--bg-soft`, which would show as a 12px
   strip over the buffer list. Keep the button transparent — the ::before
   stripe is the only visual. */
.unread-edge:hover {
  background: transparent;
}
/* One pixel up, over the LURKER header's rule, with the stripe a pixel taller
   to match: flush against the header, a seam opened between the two and rows
   scrolling under showed through it (#1511). */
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
  /* The list's accent, with its counts and icons: this is a control, not a
     row. It was the unread ROW colour, which is the colour of a name; a theme
     whose unread names are white got a white bar. The highlight variant below
     keeps the highlight colour, which is what tells the two apart. */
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
/* Grow the visible stripe a touch on hover/focus so the affordance reads as
   interactive — the button's own hit area is already comfortably large. */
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
/* The categories and the networks each sit in a wrapper of their own (they
   drag as lists), and the rule carries across the wrappers' edges. */
.net + .categories > .net:first-child,
.net + .networks > .net:first-child,
.categories + .networks > .net:first-child {
  border-top: 1px solid var(--buffer-border);
  margin-top: var(--space-2);
}
/* A network showing only its header (folded, or one with no
   channels): the bottom padding is there to space the rows off the next rule,
   and with no rows it leaves the header sitting high in its band. Without it
   the next group's top margin matches the padding above the header. */
.net:not(.system-net):not(:has(> .channels)) {
  padding-bottom: 0;
}
/* The LURKER row is the sidebar's header — a real fixed header now (#411): it's
   a flex child of the frame that sits above the scroll region and never scrolls,
   the same way the sidebar footer is pinned. Size it to the topic bar beside it:
   strip the group padding so it sits flush, give its head the topic bar's 8px
   block padding, and cap it with a 1px rule that lines up with the topic
   divider. (#355) */
.system-net {
  padding: 0;
  border-bottom: 1px solid var(--buffer-border);
  background: var(--buffer-bg);
}
.system-net .net-head {
  padding-block: var(--space-4);
  /* Trim the right padding to var(--space-2) so the always-visible inline
     + / gear / << line up with the absolutely-positioned + that the network
     headers reveal at right: var(--space-2). Without this the LURKER
     controls, being in normal flow, end at the wider var(--space-5) content edge
     and read ~6px too far left. (#411) */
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
  /* As the rows below. Selectable, a long press on a phone selected the
     network's name (#1528). */
  -webkit-user-select: none;
  user-select: none;
}
/* FRIENDS/FAVORITES section labels are headings, not buttons — no server
   buffer behind them to open. */
/* A custom category's header (#1531) is a button: a click folds it. On a
   phone it keeps its menu button beside the chevron, where a network's is
   put away: iOS gives no long-press menu, and this is the only way to its
   Rename and Delete there. */
/* Any touch screen, a tablet in the desktop layout included: nothing there
   hovers or selects a category's header to reveal its buttons. */
@media (hover: none) {
  .category-head .net-actions {
    opacity: 1;
    pointer-events: auto;
  }
}
@media (max-width: 768px) {
  .net:not(.system-net) .category-head .net-action.category-menu {
    display: flex;
    align-items: center;
    justify-content: center;
    min-width: 48px;
  }
}
/* Cross-network disambiguation on section rows: rides INSIDE the label, right
   after the buffer name — anchored to what it describes, and immune to badges
   appearing/disappearing at the row's right edge. Quiet; absent entirely on
   single-network instances. The label's own ellipsis clips it on overflow. */
.net-hint {
  /* One font size across the UI: the hint demotes itself with color alone. */
  color: var(--buffer-muted);
  margin-inline-start: var(--space-2);
}
/* Gate :hover behind (hover: hover) so iPad-in-desktop-layout (width > 768px,
   touch-only) doesn't get the iOS sticky-hover two-tap: with bare :hover the
   first tap is consumed as a hover preview, only the second activates. See
   issue #11. */
@media (hover: hover) {
  .net-head:hover {
    background: var(--buffer-selected-bg);
  }
}
.net-head.active {
  background: var(--buffer-selected-bg);
  border-left-color: var(--buffer-accent);
}

/* Network-row header actions (+ add channel/network, kebab). Hidden by
   default and revealed only when the row is engaged — hovered, selected
   (active), or keyboard-focused (#411) — so the corner stays quiet. At rest it
   shows the unread/highlight badge (or nothing); when the actions appear the
   badge steps aside so the two never stack.
   pointer-events:none while hidden is essential, not cosmetic: the actions are
   absolutely positioned over the badge, so an opacity:0 (but still hit-testable)
   overlay would swallow taps meant for the row. On a touch device in desktop
   layout (iPad, width>768) there's no hover, so without this a tap on a network
   row's right edge could fire "add channel"/options instead of opening it. */
.net-actions {
  position: absolute;
  right: var(--space-2);
  top: 50%;
  transform: translateY(-50%);
  display: flex;
  background: none;
  opacity: 0;
  pointer-events: none;
  transition: opacity 80ms linear;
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
/* Reveal triggers. Selected (active) and keyboard focus work on every device;
   hover is desktop-only (gated below) so touch doesn't get a sticky-hover
   reveal. Each also hides the badge so it doesn't sit under the actions. */
.net-head.active .net-actions,
.net-head:focus-within .net-actions {
  opacity: 1;
  pointer-events: auto;
}
/* Only the network headers hide their badge when the actions reveal —
   their actions are absolute and would overlap it. The LURKER header keeps its
   actions inline and always-visible (below), so its count never needs to hide. */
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
/* The phone layout (#1527). A network's header keeps one control, the fold
   chevron, always shown: there is no hover to reveal it, and the header is
   never the selected row there. It sits in the row's flow after the badge,
   which stays, and reaches the row's edges so a thumb finds it: a miss lands
   on the header and opens the server buffer. The add and menu buttons stay
   away: long-press has the menu where the browser gives one (iOS does not),
   and the server buffer's own kebab has it everywhere. */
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

/* LURKER header (#411): its actions ride the normal flex flow (static, not
   absolute) so they sit beside the unread count without overlapping it (which is
   also why the count never has to step aside here). The container stays visible
   because the << collapse control is a persistent affordance — but the + (add
   network), shield (admin panel) and gear (settings) reveal only on hover /
   selection / focus, like the other headers' actions. */
.system-net .net-actions {
  position: static;
  transform: none;
  opacity: 1;
  pointer-events: auto;
}
/* On pointer (hover-capable) devices, declutter the header: hide the +, shield
   and gear until the row is hovered, selected, or focused. Touch devices have no
   hover to reveal them (and display:none would make them unfocusable, so
   :focus-within couldn't help either) — so there the whole block is skipped and
   they stay visible. The collapse << is always visible on every device. */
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

/* Every header's name: a network's, the Friends and Favorites headings, and
   LURKER at the top. One themed colour (#1433); a header's state is its dot. */
.name {
  flex: 1;
  color: var(--buffer-header);
  /* Ellipsize like .label so a long network name clips instead of wrapping the
     row to two lines or running under the revealed + / kebab glyphs. min-width:0
     lets the flex item shrink below its content width so the ellipsis engages. */
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
/* The lights take the list's own three colours (look.color.buffer.connected
   and its siblings), which default to good / warn / bad: those are chosen to
   read on the chat's background, and the list can have another. */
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
/* Tree guide: top-half vertical + horizontal arm. The arm meets the row's
   vertical centerline and stops short of the label, producing ├─ / └─. */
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
/* Bottom-half vertical: only when there's a sibling below — turns └─ into ├─. */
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
/* When the pinned section is followed by a divider (i.e. there are unpinned
   buffers below), the last pinned row's spine must continue down through the
   divider — otherwise the └─ terminator would break the line. :has() scopes
   the override so an all-pinned network still terminates with └─ correctly. */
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
/* A row's name at rest, then the states that recolour it (#1433), each a
   themed colour. Later rules win, so the order is the precedence: a muted
   row, an away DM peer, an offline row, then anything new in the row. A DM
   and a channel rank the same: unread and highlight show over all of them. */
.channels li .label {
  color: var(--buffer-name);
}
.channels li.muted .label {
  color: var(--buffer-muted);
}
/* DM peer away: the list's muted colour. By default that is the gray an away
   member has in the nicklist; it follows the list, not the chat, because the
   list can have a background of its own. */
.channels li.peer-away .label {
  color: var(--buffer-muted);
}
/* Offline: a parted or disconnected channel is a history view rather than a
   live buffer, as is a DCC chat with no session, and a DM peer who is offline
   is not there to answer. One colour for all, and italics, which stay under
   an unread colour. The label alone, not the row: fading the row faded its
   tree guides too. */
.channels li.not-joined .label,
.channels li.peer-offline .label,
.channels li.dcc-closed .label {
  color: var(--buffer-offline);
  font-style: italic;
}
.channels li.unread .label {
  color: var(--buffer-unread);
}
.channels li.highlighted .label {
  color: var(--buffer-highlight);
}
/* Bold is opt-in via look.buffer_list.unread_bold — applies to plain unread
   and highlighted rows alike (highlighted implies unread on the data side). */
.buffer-list.unread-bold .channels li.unread .label,
.buffer-list.unread-bold .channels li.highlighted .label {
  font-weight: 600;
}
.label {
  flex: 1;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.badge {
  color: var(--buffer-accent);
  padding: 0 var(--space-1);
}
/* The highlight mark is drawn, as the connection lights are, and at their
   size. It was the ● character, whose size is the typeface's to decide: about
   right in a monospace font and half as big again in a sans-serif one, which
   a theme can now ask for (look.font.base). */
.badge.highlight {
  width: 7px;
  height: 7px;
  padding: 0;
  margin: 0 var(--space-1);
  border-radius: 50%;
  background: var(--buffer-highlight);
  flex: 0 0 auto;
}
/* Draft pencil is a passive "you've got unsent text here" cue, not an alert —
   render it in the muted text color so it doesn't compete with unread/
   highlight badges for attention. */
.badge.draft {
  color: var(--buffer-muted);
}

/* Per-row settings affordance (the sliders on channel/DM rows).
   Absolute so it overlays the badges rather than displacing them.
   Same reveal model as the header + buttons (#411): hidden at rest, surfaced
   when the row is hovered, selected (active), or keyboard-focused, with the
   badge stepping aside so the two never stack. Background matches the row's
   hover/active shade so the overlay reads as part of the row. Hidden on phones
   (mobile uses the topic-bar cog / single-tap); on tablets the active row and
   long-press cover it. */
.channels .row-actions {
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
  /* pointer-events:none while hidden so the invisible overlay can't swallow taps
     on the row's right edge — on iPad (width>768) an inactive row's control
     never reveals, and long-press on the row opens the same menu, so it must
     never be tappable in its own right. */
  pointer-events: none;
  transition: opacity 80ms linear;
}
/* Reveal on select (active) or keyboard focus — works on every device. */
.channels li.active .row-actions,
.channels .row-actions:focus-visible {
  opacity: 1;
  pointer-events: auto;
}
.channels li.active .badge {
  visibility: hidden;
}
/* Reveal on hover — desktop only, so touch doesn't get a sticky-hover reveal. */
@media (hover: hover) {
  .channels li:hover .row-actions {
    opacity: 1;
    pointer-events: auto;
  }
  .channels li:hover .badge {
    visibility: hidden;
  }
  .channels .row-actions:hover {
    color: var(--buffer-header);
  }
}
@media (max-width: 768px) {
  .channels .row-actions {
    display: none;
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

/* Separator between the pinned section and the auto-sorted section. The
   vertical tree spine continues through the divider (so pinned and unpinned
   read as one connected tree); a short dashed horizontal arm marks the
   section boundary — like a phantom row that says "section break". */
.pin-divider {
  position: relative;
  height: 10px;
  pointer-events: none;
  /* Channel rows carry `border-left: 2px solid transparent` (reserved for the
     active-row accent), which shifts their content box 2px right. Mirror that
     here so the divider's left:12px spine lines up with the channel rows'. */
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
/* The placeholder vuedraggable inserts during a drag — keep it visually
   subtle so it doesn't fight with the row hover state. */
.drag-ghost {
  opacity: 0.4;
  background: var(--buffer-selected-bg);
}
</style>
