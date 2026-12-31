<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<template>
  <div class="mchat">
    <section v-if="screen === 'list'" class="screen list">
      <header class="bar">
        <button type="button" class="logo" title="Open system buffer" @click="openSystemConsole">
          lurker
        </button>
        <span v-if="!connected" class="status off" title="Disconnected">●</span>
        <span class="spacer"></span>
        <button class="icon" title="Search messages" @click="openSearch(false)">
          <SearchIcon />
        </button>
        <button
          class="icon activity"
          :class="{ highlighted: hlChip.waiting.value }"
          :title="hlChip.activityTitle.value"
          :aria-label="hlChip.activityTitle.value"
          @click="openHighlights(false)"
        >
          <BellIcon />
        </button>
        <button class="icon" title="Saved messages" @click="showBookmarks = true">
          <BookmarkIcon />
        </button>
        <RouterLink class="icon" to="/settings" title="Settings">
          <SettingsIcon />
        </RouterLink>
        <!-- Shares, DCC, add network and admin fold into this menu: together
             they are wider than a phone (#1484). It takes the DCC warn colour
             while an offer waits. -->
        <button
          ref="listMenuBtn"
          class="icon"
          :class="{ pending: dccWaiting > 0 }"
          :title="listMenuTitle"
          :aria-label="listMenuTitle"
          @click="openListMenu"
        >
          <EllipsisVerticalIcon />
        </button>
      </header>
      <div class="bufferlist-wrap" @click="onBufferListClick">
        <BufferList />
      </div>
    </section>

    <section v-else-if="screen === 'buffer'" class="screen buffer">
      <header class="bar">
        <!-- The buffer list's highlight badges collapse onto this button while
             the list is off screen (#636). -->
        <button class="icon back" :title="backTitle" :aria-label="backTitle" @click="goList">
          <ArrowLeftIcon />
          <span v-if="hlChip.show.value" class="hl-chip" aria-hidden="true">{{
            hlChip.label.value
          }}</span>
        </button>
        <!-- Channels and DMs are named by the compact status bar (#222); the
             server buffer and system console have no other label. -->
        <span v-if="isServerBuffer || isVirtual" class="title">{{ bufferLabel }}</span>
        <span class="spacer"></span>
        <button
          v-if="!isVirtual && !isServerBuffer"
          class="icon"
          title="Search this buffer"
          @click="openSearch(true)"
        >
          <SearchIcon />
        </button>
        <button
          v-if="!isVirtual && !isServerBuffer"
          class="icon"
          title="Activity in this buffer"
          @click="openHighlights(true)"
        >
          <BellIcon />
        </button>
        <template v-if="isServerBuffer">
          <button
            class="icon"
            title="Join channel"
            aria-label="Join channel"
            :disabled="serverConnectionState !== 'connected'"
            @click="active && joinChannelModal.open(active.networkId)"
          >
            <PlusIcon />
          </button>
          <button
            class="icon"
            title="Channel list"
            aria-label="Channel list"
            @click="active && channelListModal.open(active.networkId)"
          >
            <HashIcon />
          </button>
        </template>
        <button
          v-if="isChannel"
          class="icon"
          title="Members"
          aria-label="Members"
          @click="goMembers"
        >
          <UsersIcon />
        </button>
        <button
          v-if="active"
          ref="bufferCogBtn"
          class="icon"
          title="Buffer actions"
          aria-label="Buffer actions"
          @click="openBufferActions"
        >
          <EllipsisVerticalIcon />
        </button>
      </header>
      <!-- Nothing else on this screen shows that the link is down. -->
      <ConnectionBanner />
      <MessageList :pending-scroll-id="pendingScrollId" />
      <StatusBar compact />
      <div
        v-if="hasInput"
        class="composer-host"
        :class="{ 'keyboard-open': keyboardOpen, 'system-input': isSystemBuffer }"
      >
        <MessageInput ref="messageInputRef" />
      </div>
    </section>

    <section v-else-if="screen === 'members'" class="screen members-screen">
      <header class="bar">
        <button class="icon back" title="Back" @click="goBufferFromMembers">
          <ArrowLeftIcon />
        </button>
        <span class="title">{{ bufferLabel }} — members</span>
      </header>
      <MemberList />
    </section>

    <NetworkForm
      v-if="networkEditor.isOpen"
      :network="networkEditor.editingNetwork ?? undefined"
      @close="closeNetworkForm"
    />
    <HighlightsModal
      v-if="showHighlights"
      :scope="highlightScope"
      @close="showHighlights = false"
      @jump="onJumpToMessage"
    />
    <BookmarksModal v-if="showBookmarks" @close="showBookmarks = false" @jump="onJumpToMessage" />
    <!-- Keyed so opening another channel starts fresh. -->
    <ChannelModal
      v-if="channelModal.current.value"
      :key="`${channelModal.current.value.networkId}::${channelModal.current.value.target}`"
      :network-id="channelModal.current.value.networkId"
      :target="channelModal.current.value.target"
      @close="channelModal.close()"
    />
    <BufferSettingsModal
      v-if="bufferSettingsModal.current.value"
      :key="`${bufferSettingsModal.current.value.networkId}::${bufferSettingsModal.current.value.bufferId}`"
      :network-id="bufferSettingsModal.current.value.networkId"
      :buffer-id="bufferSettingsModal.current.value.bufferId"
      :initial-tab="bufferSettingsModal.current.value.tab"
      @close="bufferSettingsModal.close()"
    />
    <ChannelListModal
      v-if="channelListModal.isOpen && channelListModal.networkId !== null"
      :network-id="channelListModal.networkId!"
      @close="channelListModal.close()"
    />
    <JoinChannelModal
      v-if="joinChannelModal.isOpen && joinChannelModal.networkId !== null"
      :network-id="joinChannelModal.networkId!"
      @close="joinChannelModal.close()"
    />
    <RecentUploadsModal v-if="showUploads" @close="showUploads = false" />
    <AccountLimitsModal v-if="limits.isOpen" @close="limits.close()" />
    <RecentUploadsModal v-if="dcc.panelOpen" view="dcc" @close="dcc.close()" />
    <SearchModal
      v-if="showSearch"
      :scope="searchScope"
      @close="showSearch = false"
      @jump="onJumpToMessage"
    />
    <MediaViewerModal
      v-if="viewer.isOpen && viewer.url !== null"
      :url="viewer.url"
      :share-url="viewer.shareUrl"
      :kind="viewer.current?.kind ?? null"
      :filename="viewer.current?.filename ?? null"
      :index="viewer.index"
      :count="viewer.count"
      :has-prev="viewer.hasPrev"
      :has-next="viewer.hasNext"
      @close="viewer.close()"
      @prev="viewer.prev()"
      @next="viewer.next()"
    />
    <UserProfileModal
      v-if="whois.viewer.open && whois.viewer.networkId != null"
      :nick="whois.viewer.nick"
      :network-id="whois.viewer.networkId"
    />
    <ProfileEditorModal
      v-if="profileEditor.networkId.value != null"
      :network-id="profileEditor.networkId.value"
    />
    <!-- After the profile modal, so it lands on top of it: AppModal's z-index
         is fixed and DOM order breaks the tie. -->
    <NickNoteModal
      v-if="nickNotes.editor.open && nickNotes.editor.networkId != null"
      :nick="nickNotes.editor.nick"
      :network-id="nickNotes.editor.networkId"
    />
    <CategoryNameModal v-if="categories.editor.open" />
    <ReactModal v-if="reactions.picker.open" />
    <DeleteMessageModal v-if="redactions.prompt.open" />
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import type { BufferLike } from '../composables/useBufferActions.js';
import { useNetworksStore } from '../stores/networks.js';
import { useSocket } from '../composables/useSocket.js';
import ConnectionBanner from '../components/ConnectionBanner.vue';
import { listEditMode } from '../lib/listEditMode.js';
import { useChatBootstrap } from '../composables/useChatBootstrap.js';
import { pushBuffer } from '../composables/useBufferRoute.js';
import { useActiveBuffer } from '../composables/useActiveBuffer.js';
import { useBufferSearchScope } from '../composables/useBufferSearchScope.js';
import { useBufferActions } from '../composables/useBufferActions.js';
import { useContextMenu } from '../composables/useContextMenu.js';
import type { ContextMenuItem } from '../composables/useContextMenu.js';
import BufferList from '../components/buffers/BufferList.vue';
import MessageList from '../components/messages/MessageList.vue';
import MessageInput from '../components/composer/MessageInput.vue';
import MemberList from '../components/buffers/MemberList.vue';
import type { MobileSubScreen } from '../utils/mobileScreen.js';
import StatusBar from '../components/composer/StatusBar.vue';
import NetworkForm from '../components/NetworkForm.vue';
import HighlightsModal from '../components/modals/HighlightsModal.vue';
import BookmarksModal from '../components/modals/BookmarksModal.vue';
import ChannelModal from '../components/modals/ChannelModal.vue';
import BufferSettingsModal from '../components/modals/BufferSettingsModal.vue';
import { useBufferSettingsModal } from '../composables/useBufferSettingsModal.js';
import { useChannelModal } from '../composables/useChannelModal.js';
import ChannelListModal from '../components/modals/ChannelListModal.vue';
import JoinChannelModal from '../components/modals/JoinChannelModal.vue';
import RecentUploadsModal from '../components/modals/RecentUploadsModal.vue';
import AccountLimitsModal from '../components/modals/AccountLimitsModal.vue';
import { useAccountLimits } from '../composables/useAccountLimits.js';
import SearchModal from '../components/modals/SearchModal.vue';
import NickNoteModal from '../components/modals/NickNoteModal.vue';
import CategoryNameModal from '../components/modals/CategoryNameModal.vue';
import ReactModal from '../components/modals/ReactModal.vue';
import DeleteMessageModal from '../components/modals/DeleteMessageModal.vue';
import UserProfileModal from '../components/modals/UserProfileModal.vue';
import MediaViewerModal from '../components/modals/MediaViewerModal.vue';
import { screenForRoute } from '../utils/mobileScreen.js';
import { backOrPush } from '../utils/routerBack.js';
import { shouldLeaveMembers } from '../utils/bufferNav.js';
import { useNickNotesStore } from '../stores/nickNotes.js';
import { useCategoriesStore } from '../stores/categories.js';
import { useReactionsStore } from '../stores/reactions.js';
import { useRedactionsStore } from '../stores/redactions.js';
import { useDccStore } from '../stores/dcc.js';
import { useWhoisStore } from '../stores/whois.js';
import { useChannelListModal } from '../composables/useChannelListModal.js';
import { useJoinChannelModal } from '../composables/useJoinChannelModal.js';
import { useMediaViewer } from '../composables/useMediaViewer.js';
import { useNetworkEditor } from '../composables/useNetworkEditor.js';
import { useProfileEditor } from '../composables/useProfileEditor.js';
import ProfileEditorModal from '../components/modals/ProfileEditorModal.vue';
import { useNetworkActions } from '../composables/useNetworkActions.js';
import { useJumpToMessage } from '../composables/useJumpToMessage.js';
import { useVisualViewport } from '../composables/useVisualViewport.js';
import { useHighlightChip } from '../composables/useHighlightChip.js';
import { useBuffersStore } from '../stores/buffers.js';
import { useAuthStore } from '../stores/auth.js';
import { SYSTEM_KEY } from '../lib/virtualBuffers.js';
import { listBarMenuItems } from '../lib/listBarMenu.js';
import {
  ArrowLeftIcon,
  BellIcon,
  BookmarkIcon,
  EllipsisVerticalIcon,
  HashIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  UsersIcon,
} from '@lucide/vue';

const networks = useNetworksStore();
const buffers = useBuffersStore();
const router = useRouter();
const route = useRoute();
const auth = useAuthStore();
const limits = reactive(useAccountLimits());

const showAdminEntry = computed(() => auth.isAdmin);

const hlChip = useHighlightChip();
// The chip is aria-hidden; screen readers get the count here as words.
const backTitle = computed(() =>
  hlChip.show.value
    ? `Back — ${hlChip.label.value} highlight${hlChip.count.value === 1 ? '' : 's'}`
    : 'Back',
);
const { connected } = useSocket();
const { keyboardOpen } = useVisualViewport();
const {
  active,
  activeKey,
  activeBuf,
  isChannel,
  isServerBuffer,
  bufferLabel,
  isSystemBuffer,
  isVirtual,
  hasInput,
} = useActiveBuffer();
const bufferActions = useBufferActions();
const menu = useContextMenu();
const nickNotes = useNickNotesStore();
const categories = useCategoriesStore();
const reactions = useReactionsStore();
const redactions = useRedactionsStore();
const dcc = useDccStore();
const whois = useWhoisStore();

function openSystemConsole() {
  // activate(), not networks.activateSystem: the system buffer needs the
  // read-state lifecycle (divider snapshot, mark-read on entry).
  buffers.activate(null, SYSTEM_KEY);
  // By name, not id: this buffer has to open before the server has answered.
  void router.push('/system');
}

const channelListModal = reactive(useChannelListModal());
const joinChannelModal = reactive(useJoinChannelModal());
const viewer = reactive(useMediaViewer());
const networkEditor = reactive(useNetworkEditor());
const profileEditor = useProfileEditor();
const networkActions = useNetworkActions();

// `screen` is derived from the route, never assigned (#744/#200):
// `/` → list, `/buffer/<id>` → buffer, `/buffer/<id>/members` → members.
// A cold launch stays on the list until the routed buffer arrives.
//
// True while the active buffer is an IRC buffer with no row id yet, such as an
// optimistically opened DM. Nothing can route to it.
const activeLacksId = computed(() => {
  const buf = activeBuf.value as { id?: number; networkId?: number | null } | null;
  return !!buf && buf.networkId != null && buf.id == null;
});

const subScreen = computed((): MobileSubScreen => {
  if (route.name === 'buffer-members') return 'members';
  return null;
});
const screen = computed(() =>
  screenForRoute(
    route.params.id,
    subScreen.value,
    !!activeKey.value,
    route.name === 'system',
    activeLacksId.value,
  ),
);

const showBookmarks = ref(false);
const channelModal = useChannelModal();
const bufferSettingsModal = useBufferSettingsModal();
// Its open state is module-level and would survive into the next session to
// mount this view.
onBeforeUnmount(() => channelModal.close());
onBeforeUnmount(() => bufferSettingsModal.close());
const showUploads = ref(false);
const pendingScrollId = ref<number | null>(null);
const messageInputRef = ref<{ focus: () => void } | null>(null);
const bufferCogBtn = ref<HTMLElement | null>(null);

const { showSearch, showHighlights, searchScope, highlightScope, openSearch, openHighlights } =
  useBufferSearchScope();

function openBufferActions() {
  const a = active.value;
  const el = bufferCogBtn.value;
  if (!a || !el) return;
  const items: ContextMenuItem[] = [];
  if (isServerBuffer.value) {
    items.push(...networkActions.serverBufferItems(a.networkId));
  } else {
    items.push(...bufferActions.buildItems(activeBuf.value as BufferLike));
  }
  if (items.length === 0) return;
  const rect = el.getBoundingClientRect();
  menu.open(items, rect.left, rect.bottom + 2, el);
}

function openAddNetwork() {
  networkEditor.open();
}

const listMenuBtn = ref<HTMLElement | null>(null);
// Zero when the menu has no DCC row: the kebab only signals what is inside it.
const dccWaiting = computed(() => (dcc.entryShown ? dcc.pendingCount : 0));
const listMenuTitle = computed(() => {
  const n = dccWaiting.value;
  return n > 0 ? `More — ${n} DCC ${n === 1 ? 'offer' : 'offers'} waiting` : 'More';
});
function openListMenu() {
  const el = listMenuBtn.value;
  if (!el) return;
  const items = listBarMenuItems(
    {
      sharesOff: !auth.canUpload,
      dcc: dcc.entryShown,
      dccPending: dcc.pendingCount,
      admin: showAdminEntry.value,
    },
    {
      shares: () => (auth.canUpload ? (showUploads.value = true) : limits.open()),
      dcc: () => dcc.open(),
      addNetwork: openAddNetwork,
      editList: () => (listEditMode.value = true),
      admin: () => void router.push('/admin'),
    },
  );
  const rect = el.getBoundingClientRect();
  menu.open(items, rect.left, rect.bottom + 2, el);
}

const serverConnectionState = computed(() => {
  if (!active.value || !isServerBuffer.value) return null;
  return networks.states[active.value.networkId]?.state ?? null;
});

function closeNetworkForm() {
  networkEditor.close();
}

// Send DM from a nick menu changes activeKey while on the members screen, and
// the route has to follow. shouldLeaveMembers excludes a cold refresh of
// /buffer/:id/members, where useBufferRoute activates the buffer already routed.
watch(activeKey, () => {
  if (subScreen.value == null) return;
  const buf = activeBuf.value as { id?: number } | null;
  if (shouldLeaveMembers(buf?.id, route.params.id)) openActiveBuffer();
});

// useBufferRoute's activeKey → URL watcher does nothing when an activation
// leaves activeKey unchanged (re-tapping the last buffer, or the logo while on
// `:system:`), so those navigate here.
function openActiveBuffer() {
  const buf = activeBuf.value as { id?: number; networkId?: number | null } | null;
  if (!buf) return;
  // The system console routes by name: it may have no row id yet.
  if (buf.networkId == null) {
    void router.push('/system');
    return;
  }
  if (buf.id != null) {
    pushBuffer(router, buf.id);
    return;
  }
  // An optimistically opened DM has no row id until a message is sent. No
  // navigation: pushing `/` would strand the user on the list, away from the
  // composer. `screen` shows it via activeLacksId until the id lands.
}

function onBufferListClick(e: MouseEvent) {
  // :not(.section-head): the FRIENDS/FAVORITES headers are inert labels.
  const hit = (e.target as Element).closest('.channels li, .net-head:not(.section-head)');
  if (!hit) return;
  // BufferList's own @click ran first (bubbling), so activeKey is current.
  openActiveBuffer();
}

function goList() {
  // An optimistically opened buffer has no URL, so the route may already be
  // `/`, where a push is a no-op and the screen would stay on the DM.
  if (activeLacksId.value) {
    buffers.leaveActive();
    return;
  }
  void router.push('/');
}

// Landing on the list leaves the active buffer (#1527): kept active, it would
// mark new lines read from a screen that does not show them. Not in
// useBufferRoute, where `/` keeps the buffer for the desktop shell. A buffer
// with no id is shown at `/` and is left alone.
// flush 'post': the buffer screen unmounts first, still knowing its buffer, so
// the composer can send typing-stopped.
// immediate: a desktop window at `/` narrowed to this layout arrives on the
// list without a route change.
watch(
  () => route.name,
  (name) => {
    if (name === 'chat' && !activeLacksId.value) buffers.leaveActive();
  },
  { flush: 'post', immediate: true },
);

// The members screen can be the first history entry (refresh, shared link),
// where back() does nothing or leaves the app.
function goBufferFromMembers() {
  backOrPush(router, route.params.id ? `/buffer/${route.params.id}` : '/');
}

function goMembers() {
  // The active buffer's id, not route.params.id: a buffer shown via
  // activeLacksId leaves the route naming the previous buffer.
  const buf = activeBuf.value as { id?: number } | null;
  if (buf?.id != null) void router.push(`/buffer/${buf.id}/members`);
}

const onJumpToMessage = useJumpToMessage({
  pendingScrollId,
  // A jump into the buffer already active leaves activeKey unchanged, so
  // nothing else would move off the list.
  afterActivate: openActiveBuffer,
});

useChatBootstrap({ onJump: onJumpToMessage });
</script>

<style scoped>
/* 100dvh shrinks with the iOS soft keyboard, so the input bar rides up with
   it. Chrome Android does the same only with interactive-widget=resizes-content
   in the viewport meta (#581). No position: fixed or JS-tracked offset: those
   fight iOS auto-scroll and an iOS 26 visualViewport regression (phantom
   positive values after keyboard dismiss). */
.mchat {
  height: 100dvh;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.screen {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.bar {
  background: var(--header-bg);
  display: flex;
  align-items: center;
  gap: var(--space-4);
  padding: var(--space-5) var(--space-6);
  border-bottom: 1px solid var(--border);
  flex: 0 0 auto;
}
.screen.list .bar {
  background: var(--buffer-bg);
  border-bottom-color: var(--buffer-border);
}
.screen.list .logo,
.screen.list .icon {
  color: var(--buffer-accent);
}
.screen.list .logo:hover,
.screen.list .icon:hover {
  color: var(--buffer-header);
}
.screen.list .icon:disabled:hover {
  color: var(--buffer-accent);
}
.screen.list .status.off {
  color: var(--buffer-disconnected);
}
.screen.list .icon.pending,
.screen.list .icon.pending:hover {
  color: var(--warn);
}
.screen.list .icon.highlighted,
.screen.list .icon.highlighted:hover {
  color: var(--buffer-highlight);
}
.logo {
  color: var(--accent);
  font-weight: bold;
  background: transparent;
  border: none;
  padding: 0;
  font: inherit;
  cursor: pointer;
}
.status.off {
  color: var(--bad);
}
.title {
  color: var(--accent);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}
.spacer {
  flex: 1;
}
.icon {
  background: none;
  border: none;
  color: var(--accent);
  padding: var(--space-2) var(--space-4);
  cursor: pointer;
  font: inherit;
  text-decoration: none;
  min-width: 36px;
  min-height: 36px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.icon:hover {
  color: var(--fg);
}
.icon.pending,
.icon.pending:hover {
  color: var(--warn);
}
.icon:disabled {
  opacity: 0.4;
  cursor: default;
}
.icon:disabled:hover {
  color: var(--accent);
}
.icon.back {
  margin-left: -4px;
  gap: var(--space-2);
}
/* A tint, not a solid fill: --buffer-highlight is user-themeable, so a fixed
   label colour could be unreadable on it. Mixed against --bg so the pill is
   opaque where it overlaps the back arrow at larger font sizes. */
.icon.back .hl-chip {
  padding: 0 var(--space-2);
  border-radius: var(--radius-pill);
  font-size: 0.85em;
  color: var(--buffer-highlight);
  background: color-mix(in srgb, var(--buffer-highlight) 24%, var(--bg));
}
/* min-height: 0 on .screen plus flex: 1 here lets the list scroll without
   pushing the input off screen. */
.buffer :deep(.message-list) {
  flex: 1;
  min-height: 0;
}
.buffer :deep(.status-bar) {
  flex: 0 0 auto;
}

/* iOS Safari brings a focused input into view by scrolling its nearest
   scrollable ancestor, or the visualViewport when there is none, which leaves
   a gap above the keyboard. overflow-y: scroll makes this that ancestor;
   nothing actually scrolls. */
.composer-host {
  flex: 0 0 auto;
  overflow-y: scroll;
  -webkit-overflow-scrolling: touch;
  touch-action: pan-y;
  scrollbar-width: none;
}
.composer-host::-webkit-scrollbar {
  display: none;
}
/* Standalone only: Mobile Safari's bottom chrome already clears the home
   indicator. The keyboard covers that zone when open. */
@media (display-mode: standalone) {
  .composer-host {
    padding-bottom: env(safe-area-inset-bottom, 0px);
  }
}
.composer-host.keyboard-open {
  padding-bottom: 0;
}
.composer-host :deep(.input) {
  flex: 0 0 auto;
}
/* The compact status bar carries the border above the input, but it is hidden
   in the system buffer. */
.composer-host.system-input :deep(.input) {
  border-top: 1px solid var(--border);
}

.members-screen :deep(.members) {
  flex: 1;
  min-height: 0;
}

.bufferlist-wrap {
  background: var(--buffer-bg);
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.bufferlist-wrap :deep(.buffer-list) {
  flex: 1;
  min-height: 0;
}
</style>
