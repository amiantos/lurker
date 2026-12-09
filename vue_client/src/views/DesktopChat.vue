<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<template>
  <div
    class="chat"
    :class="{
      'sidebar-collapsed': !showChannels,
      'members-collapsed': !showMembers,
      'system-active': isSystemBuffer,
      'thread-open': !!threadRoute,
    }"
    @click="onChatClick"
  >
    <aside class="sidebar" :class="{ collapsed: !showChannels }">
      <!-- The "lurker" header + connection dot live in BufferList's LURKER row
           (#355); the collapse control lives there too. When collapsed the list
           is unmounted, so the expand control returns to the top of the rail. -->
      <BufferList v-if="showChannels" />
      <!-- Collapsing the list takes its per-row highlight badges with it, so the
           control that brings it back carries their total (#636). Unlike the
           DCC button below this one IS a count badge: the number is the
           information here, not a state the glyph could stand in for. -->
      <button
        v-else
        class="link rail-toggle"
        :title="railToggleTitle"
        :aria-label="railToggleTitle"
        @click="toggleChannels"
      >
        <ChevronsRightIcon />
        <span v-if="hlChip.show.value" class="hl-chip" aria-hidden="true">{{
          hlChip.label.value
        }}</span>
      </button>
      <div ref="footEl" class="sidebar-foot" :class="{ 'foot-wrapped': footWrapped }">
        <!-- Settings and Add-network normally live in the LURKER header (#411),
             but that header is unmounted while the sidebar is collapsed, so the
             rail offers them here instead — collapsed-only to avoid duplicating
             the header controls when expanded. -->
        <button v-if="!showChannels" class="link" @click="openSettings" title="Settings">
          <SettingsIcon />
        </button>
        <button
          v-if="!showChannels && showAdminEntry"
          class="link"
          @click="openAdmin"
          title="Admin panel"
          aria-label="Admin panel"
        >
          <ShieldCogIcon />
        </button>
        <button v-if="!showChannels" class="link" @click="openAddNetwork" title="Add network">
          <PlusIcon />
        </button>
        <button class="link" @click="openSearch(false)" title="Search messages">
          <SearchIcon />
        </button>
        <button
          class="link activity"
          :class="{ highlighted: hlChip.waiting.value }"
          :title="hlChip.activityTitle.value"
          :aria-label="hlChip.activityTitle.value"
          @click="openHighlights(false)"
        >
          <BellIcon />
        </button>
        <button class="link" @click="showBookmarks = true" title="Saved messages">
          <BookmarkIcon />
        </button>
        <button
          class="link"
          :title="auth.canUpload ? 'Shares' : auth.uploadsOffTitle"
          @click="auth.canUpload ? (showUploads = true) : limits.open()"
        >
          <ShareIcon />
        </button>
        <DccButton class="link" />
      </div>
    </aside>

    <!-- Topic bar: always rendered so the back/forward history controls (#411)
         are present in every state, even before any buffer is selected. The nav
         cluster is anchored at the far left, left of the buffer title; the meta
         (name + topic) and per-buffer actions render conditionally beside it. -->
    <header class="topic">
      <div class="topic-nav">
        <button
          type="button"
          class="link nav-btn"
          title="Back"
          aria-label="Back"
          :disabled="!navHistory.canBack"
          @click="navHistory.back()"
        >
          <ChevronLeftIcon />
        </button>
        <button
          type="button"
          class="link nav-btn"
          title="Forward"
          aria-label="Forward"
          :disabled="!navHistory.canForward"
          @click="navHistory.forward()"
        >
          <ChevronRightIcon />
        </button>
      </div>
      <div class="topic-meta">
        <span v-if="isVirtual || active" class="buffer"
          >{{ bufferLabel }}<BufferStatusIcons v-if="statusBuf" :buf="statusBuf"
        /></span>
        <template v-if="active && topic">
          <!-- A channel topic is user prose: auto-link it and open the full
               view on click. A DM's pseudo-topic is the peer's ident@host —
               an identity string, not prose; auto-linking turns the host into
               a bogus email/URL link, so it renders as plain static text. -->
          <button
            v-if="isChannel"
            type="button"
            class="topic-text"
            title="Channel settings"
            @click="active && channelModal.open(active.networkId, active.target)"
          >
            <LinkedText :text="topic" />
          </button>
          <span v-else class="topic-text">{{ topic }}</span>
        </template>
      </div>
      <div class="topic-actions">
        <template v-if="active && !isVirtual">
          <!-- Search & highlights scoped to this buffer (channels/DMs only) —
               parity with the mobile topic bar. The server buffer has no
               per-buffer scope, so it's excluded. -->
          <template v-if="!isServerBuffer">
            <button
              v-if="isChannel"
              type="button"
              class="link"
              title="Channel settings"
              aria-label="Channel settings"
              @click="active && channelModal.open(active.networkId, active.target)"
            >
              <SlidersHorizontalIcon />
            </button>
            <button
              type="button"
              class="link"
              title="Search this buffer"
              aria-label="Search this buffer"
              @click="openSearch(true)"
            >
              <SearchIcon />
            </button>
            <button
              type="button"
              class="link"
              title="Activity in this buffer"
              aria-label="Activity in this buffer"
              @click="openHighlights(true)"
            >
              <BellIcon />
            </button>
          </template>
          <template v-if="isServerBuffer">
            <button
              type="button"
              class="link"
              title="Join channel"
              aria-label="Join channel"
              :disabled="serverConnectionState !== 'connected'"
              @click="active && joinChannelModal.open(active.networkId)"
            >
              <PlusIcon />
            </button>
            <button
              type="button"
              class="link"
              title="Channel list"
              aria-label="Channel list"
              @click="active && channelListModal.open(active.networkId)"
            >
              <HashIcon />
            </button>
            <button
              type="button"
              class="link"
              :title="serverConnectActionLabel"
              :aria-label="serverConnectActionLabel"
              @click="toggleServerConnection"
            >
              <component :is="serverConnectActionIcon" />
            </button>
            <button class="link" title="Edit network" @click="editActiveNetwork">
              <SettingsIcon />
            </button>
          </template>
          <template v-else-if="isDmHeader">
            <button
              type="button"
              class="link"
              title="View profile"
              aria-label="View profile"
              @click="openDmProfile"
            >
              <IdCardIcon />
            </button>
            <button
              type="button"
              class="link"
              :title="dmNoteLabel"
              :aria-label="dmNoteLabel"
              @click="openDmNote"
            >
              <StickyNoteIcon />
            </button>
            <button
              v-if="dcc.canSend"
              type="button"
              class="link"
              :title="dmSendLabel"
              :aria-label="dmSendLabel"
              @click="sendDmFile"
            >
              <FileUpIcon />
            </button>
          </template>
          <template v-else-if="isChannel">
            <!-- Reply threads (#1225): the channel's threads, in the column
                 beside the chat while one is up. -->
            <button
              v-if="threadsOn"
              type="button"
              class="link threads-btn"
              :class="{ 'is-active': !!threadRoute }"
              :title="threadsTitle"
              :aria-label="threadsTitle"
              @click="toggleThreads"
            >
              <MessagesSquareIcon />
              <span v-if="threadHighlights > 0" class="hl-chip" aria-hidden="true">{{
                threadHighlights
              }}</span>
            </button>
            <button
              class="link"
              :title="showMembers ? 'Hide members' : 'Show members'"
              :aria-label="showMembers ? 'Hide members' : 'Show members'"
              @click="toggleMembers"
            >
              <UsersIcon />
            </button>
            <span
              v-if="memberCount != null"
              class="member-count"
              :title="`${memberCount} ${memberCount === 1 ? 'user' : 'users'} in channel`"
              >{{ memberCount }}</span
            >
          </template>
        </template>
      </div>
    </header>
    <div class="topic-divider"></div>

    <MessageList ref="messageListRef" :pending-scroll-id="pendingScrollId" />
    <MemberList v-if="showMembers && hasNicklist" />
    <!-- The thread panel (#1225): a column of its own, on the grid's rows. -->
    <ThreadPanel v-if="threadRoute" />
    <!-- Collapsing the list takes the LURKER row's status light with it. -->
    <ConnectionBanner v-if="!showChannels" class="connection-slot" />
    <StatusBar />
    <MessageInput v-if="hasInput" ref="messageInputRef" />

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
    <!-- For the channel it was opened for, whatever the active buffer does
         meanwhile; keyed so opening another channel starts fresh. -->
    <ChannelModal
      v-if="channelModal.current.value"
      :key="`${channelModal.current.value.networkId}::${channelModal.current.value.target}`"
      :network-id="channelModal.current.value.networkId"
      :target="channelModal.current.value.target"
      @close="channelModal.close()"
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
    <QuickSwitcher v-if="showSwitcher" @close="showSwitcher = false" />
    <SearchModal
      v-if="showSearch"
      :scope="searchScope"
      @close="showSearch = false"
      @jump="onJumpToMessage"
    />
    <KeyboardHelpModal v-if="showKbdHelp" @close="showKbdHelp = false" />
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
    <!-- NickNoteModal comes last so when both are open (edit-note-from-profile)
         it lands on top — AppModal uses a fixed z-index, so DOM order is the
         tiebreaker. -->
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
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import type { Network } from '../stores/networks.js';
import { useBuffersStore, type Buffer } from '../stores/buffers.js';
import { connectionToggleFailed } from '../composables/useNetworkActions.js';
import { SYSTEM_KEY } from '../lib/virtualBuffers.js';
import { useRecentBuffersStore } from '../stores/recentBuffers.js';
import { useSocket } from '../composables/useSocket.js';
import ConnectionBanner from '../components/ConnectionBanner.vue';
import { canDisconnect, useNetworksStore } from '../stores/networks.js';
import { useChatBootstrap } from '../composables/useChatBootstrap.js';
import { useActiveBuffer } from '../composables/useActiveBuffer.js';
import { useBufferSearchScope } from '../composables/useBufferSearchScope.js';
import { useHighlightChip } from '../composables/useHighlightChip.js';
import { useSettingsStore } from '../stores/settings.js';
import { useAuthStore } from '../stores/auth.js';
import BufferList from '../components/BufferList.vue';
import MessageList from '../components/MessageList.vue';
import BufferStatusIcons from '../components/BufferStatusIcons.vue';
import MessageInput from '../components/MessageInput.vue';
import MemberList from '../components/MemberList.vue';
import ThreadPanel from '../components/ThreadPanel.vue';
import { useThreadsStore } from '../stores/threads.js';
import {
  navigateThread,
  onThreadNav,
  requestThreadNav,
  useThreadRoute,
} from '../composables/useThreadNav.js';
import StatusBar from '../components/StatusBar.vue';
import NetworkForm from '../components/NetworkForm.vue';
import HighlightsModal from '../components/HighlightsModal.vue';
import BookmarksModal from '../components/BookmarksModal.vue';
import LinkedText from '../components/LinkedText.vue';
import ChannelModal from '../components/ChannelModal.vue';
import { useChannelModal } from '../composables/useChannelModal.js';
import ChannelListModal from '../components/ChannelListModal.vue';
import JoinChannelModal from '../components/JoinChannelModal.vue';
import RecentUploadsModal from '../components/RecentUploadsModal.vue';
import AccountLimitsModal from '../components/AccountLimitsModal.vue';
import { useAccountLimits } from '../composables/useAccountLimits.js';
import DccButton from '../components/DccButton.vue';
import { dccChatPeer, isDccChatTarget } from '../../../shared/channels.js';
import QuickSwitcher from '../components/QuickSwitcher.vue';
import SearchModal from '../components/SearchModal.vue';
import KeyboardHelpModal from '../components/KeyboardHelpModal.vue';
import NickNoteModal from '../components/NickNoteModal.vue';
import CategoryNameModal from '../components/CategoryNameModal.vue';
import ReactModal from '../components/ReactModal.vue';
import DeleteMessageModal from '../components/DeleteMessageModal.vue';
import UserProfileModal from '../components/UserProfileModal.vue';
import MediaViewerModal from '../components/MediaViewerModal.vue';
import { useKeyboardShortcuts } from '../composables/useKeyboardShortcuts.js';
import { useNicklistCollapseStore } from '../stores/nicklistCollapse.js';
import { shouldOpenSystemBufferOnLoad } from '../utils/defaultBuffer.js';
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
import ProfileEditorModal from '../components/ProfileEditorModal.vue';
import { useJumpToMessage } from '../composables/useJumpToMessage.js';
import { useNavHistoryStore } from '../stores/navHistory.js';
import {
  BellIcon,
  BookmarkIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ChevronsRightIcon,
  FileUpIcon,
  HashIcon,
  IdCardIcon,
  MessagesSquareIcon,
  PlugIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  ShareIcon,
  ShieldCogIcon,
  SlidersHorizontalIcon,
  StickyNoteIcon,
  UnplugIcon,
  UsersIcon,
} from '@lucide/vue';

const networks = useNetworksStore();
const buffers = useBuffersStore();
// Registers the WebSocket connect lifecycle (onMounted) for the desktop shell —
// must be called even though we don't read `connected` here (the LURKER row's
// status light reads the exported `connected` ref directly). Without this call
// the socket never opens: red status light + no buffers (#355 regression).
useSocket();

const {
  active,
  activeBuf,
  topic,
  isServerBuffer,
  isChannel,
  bufferLabel,
  isSystemBuffer,
  isVirtual,
  hasInput,
  hasNicklist,
} = useActiveBuffer();

const settings = useSettingsStore();
const auth = useAuthStore();
const limits = reactive(useAccountLimits());
const nicklistCollapse = useNicklistCollapseStore();
const nickNotes = useNickNotesStore();
const categories = useCategoriesStore();
const reactions = useReactionsStore();
const redactions = useRedactionsStore();
const dcc = useDccStore();
const whois = useWhoisStore();

// Not reactive()-wrapped: the chip's fields stay refs so the template can read
// them as `hlChip.show.value`, which keeps this identical to MobileChat's use.
const hlChip = useHighlightChip();
// The count is aria-hidden in the markup — screen readers get it here instead,
// as words rather than a bare number floating beside "Show channel list".
const railToggleTitle = computed(() =>
  hlChip.show.value
    ? `Show channel list — ${hlChip.label.value} highlight${hlChip.count.value === 1 ? '' : 's'}`
    : 'Show channel list',
);

const channelListModal = reactive(useChannelListModal());
const joinChannelModal = reactive(useJoinChannelModal());
const viewer = reactive(useMediaViewer());
const networkEditor = reactive(useNetworkEditor());
const profileEditor = useProfileEditor();
const navHistory = useNavHistoryStore();
const showBookmarks = ref(false);
const channelModal = useChannelModal();
// Its open state is module-level: leaving the chat view (a logout, say) must
// not leave it open for whoever's session mounts the view next.
onBeforeUnmount(() => channelModal.close());
const showUploads = ref(false);
const showSwitcher = ref(false);
const showKbdHelp = ref(false);
const pendingScrollId = ref<number | null>(null);

// Search & Highlights modal state + per-buffer `in:/on:` scoping, shared with
// MobileChat (#496).
const { showSearch, showHighlights, searchScope, highlightScope, openSearch, openHighlights } =
  useBufferSearchScope();
const messageInputRef = ref<{ focus: () => void } | null>(null);
const messageListRef = ref<{ scrollByPage: (dir: number) => void } | null>(null);

// Any modal open? Type-ahead must not steal focus from a modal's own fields.
const anyModalOpen = computed(
  () =>
    networkEditor.isOpen ||
    limits.isOpen ||
    showHighlights.value ||
    showBookmarks.value ||
    !!channelModal.current.value ||
    channelListModal.isOpen ||
    joinChannelModal.isOpen ||
    viewer.isOpen ||
    showUploads.value ||
    dcc.panelOpen ||
    showSwitcher.value ||
    showSearch.value ||
    showKbdHelp.value ||
    // Its focus can sit on a button (no reason field on an E2E channel), where
    // a typed key would otherwise go to the composer behind it.
    redactions.prompt.open,
);

useKeyboardShortcuts({
  onOpenSwitcher: () => {
    showSwitcher.value = true;
  },
  onOpenHelp: () => {
    showKbdHelp.value = true;
  },
  onOpenSearch: () => {
    openSearch(false);
  },
  onTypeAhead: () => {
    if (anyModalOpen.value || !active.value) return;
    messageInputRef.value?.focus();
  },
  onScrollMessages: (dir) => {
    if (anyModalOpen.value) return;
    messageListRef.value?.scrollByPage(dir);
  },
});

const showChannels = computed(() => settings.effective('look.layout.show_channel_list'));

// Sidebar-foot wrap detector. At large `look.font.size` settings the six icons
// overflow the fixed 220px sidebar and flex-wrap to a second row. Browser's
// natural wrap packs as-many-as-fit on row 1 (5+1 or 4+2 looks lopsided);
// we'd rather show a clean 3+3 split. Measure offsetTop of first vs last
// icon in the natural flex layout — when they differ, the row wrapped, and
// `.foot-wrapped` swaps the flex layout for a 3-column grid. The class is
// stripped before measuring so we read the flex state, not our own override
// (otherwise the icons would always be on different rows and we'd be stuck
// in 3+3 even after the user shrinks the font back down). The detector
// also bails out and clears the flag while the sidebar is collapsed: the
// collapsed rail uses `flex-direction: column` so every icon stacks on its
// own row, which would otherwise stick the flag true and force the 3-col
// grid on re-expand even at default font.
const footEl = ref<HTMLElement | null>(null);
const footWrapped = ref(false);
async function measureFootWrap() {
  const el = footEl.value;
  if (!el || el.children.length < 2) return;
  if (!showChannels.value) {
    footWrapped.value = false;
    return;
  }
  if (footWrapped.value) {
    footWrapped.value = false;
    await nextTick();
  }
  const first = (el.children[0] as HTMLElement).offsetTop;
  const last = (el.children[el.children.length - 1] as HTMLElement).offsetTop;
  footWrapped.value = first !== last;
}
watch(
  () => settings.effective('look.font.size'),
  () => void measureFootWrap(),
);
// Re-measure when the sidebar expands — we cleared the flag on collapse, so
// without this the foot would stay flex-wrapped (5+1 / 4+2) even at fonts
// that triggered the grid before the user collapsed.
watch(showChannels, async (open) => {
  if (!open) return;
  await nextTick();
  void measureFootWrap();
});
onMounted(measureFootWrap);

// True when the active buffer is a DM (not a channel, not the network's
// server buffer). Drives the clickable DM header that opens the user
// profile modal — channel headers stay non-interactive.
const isDmHeader = computed(() => {
  if (!active.value) return false;
  if (isChannel.value || isServerBuffer.value) return false;
  return true;
});
function openDmProfile() {
  if (!active.value) return;
  whois.openViewer(active.value.networkId, active.value.target);
}
// DM note button — mirrors the old context-menu entry, surfaced inline so the
// per-peer note is one click from the conversation. Label flips once a note
// exists so the button doubles as a "has a note" tell.
const dmNoteLabel = computed(() =>
  active.value && nickNotes.hasNote(active.value.networkId, active.value.target)
    ? 'Edit note'
    : 'Add note',
);
function openDmNote() {
  if (!active.value) return;
  nickNotes.openEditor(active.value.networkId, active.value.target);
}
// Send this peer a file over DCC (#1085): the DCC window, picking one for them.
// A `=nick` chat's peer is the nick. In a secure chat's buffer the file goes
// the same way (#1157): one button, and it follows the conversation it sits
// on; the menus carry both kinds.
const dmSendSecure = computed(() => {
  const a = active.value;
  return !!a && isDccChatTarget(a.target) && networks.isDccChatSecure(a.networkId, a.target);
});
const dmSendLabel = computed(() =>
  dmSendSecure.value ? 'Send file (secure DCC)' : 'Send file (DCC)',
);
function sendDmFile() {
  if (!active.value) return;
  const t = active.value.target;
  dcc.openSendTo(
    active.value.networkId,
    isDccChatTarget(t) ? dccChatPeer(t) : t,
    dmSendSecure.value,
  );
}

// Channel notification level (always/highlights/nothing/muted) now lives in the
// buffer context-menu ladder (right-click the sidebar row, or the topic-bar cog),
// so there is no dedicated topic-bar bell anymore (issue #359).

// The buffer whose standing facts sit by its name in the topic bar (#422): a
// channel or a DM. The system console, a server buffer and the virtual ones
// have none.
const statusBuf = computed((): Buffer | null => {
  const buf = activeBuf.value as Buffer | null;
  return buf && (buf.kind === 'channel' || buf.kind === 'dm') ? buf : null;
});

// User count for the active channel buffer. Sits in the topic bar (next to
// the members-toggle button) rather than the status bar — the count is a
// property of the channel, so the channel header is the natural home.
const memberCount = computed(() => {
  if (!isChannel.value) return null;
  const buf = activeBuf.value as Buffer | null;
  // Unknown until the list has arrived (lurker#1292): a count of what has been
  // pieced together from joins is not the room's size.
  if (buf?.membersKnown !== 'full') return null;
  return buf.members?.length ?? null;
});

// ─── Reply threads (#1225) ──────────────────────────────────────────────────
// The panel is a route (useThreadNav): chips, the slash command and jumps into
// a hidden reply ask for one, and this shell navigates.
const threadRoute = useThreadRoute();
const threadsOn = computed(() => settings.effective('chat.threads') === true);
const offThreadNav = onThreadNav((nav) => navigateThread(router, nav));
onBeforeUnmount(offThreadNav);

// Threads here with a highlight the user hasn't seen (threads-changed): the
// channel's list hides the reply, so the button carries the badge.
const threadsStore = useThreadsStore();
const threadHighlights = computed(() =>
  threadsStore.highlightedThreadsFor((activeBuf.value as { id?: number } | null)?.id),
);
const threadsTitle = computed(() =>
  threadHighlights.value > 0
    ? `Threads — ${threadHighlights.value} with a new highlight`
    : 'Threads',
);

function toggleThreads() {
  const buf = activeBuf.value as { id?: number } | null;
  if (buf?.id == null) return;
  requestThreadNav(
    threadRoute.value ? { kind: 'close', bufferId: buf.id } : { kind: 'list', bufferId: buf.id },
  );
}

// Per-channel nicklist visibility. A channel the user has explicitly toggled
// carries an override (true = collapsed); otherwise the global
// look.layout.show_member_list default applies. DMs and server buffers have no
// member list at all, so the toggle and panel are hidden for them entirely.
// While a thread panel is up it yields the room (#1225): nothing is written,
// so it is back the moment the panel closes.
const showMembers = computed(() => {
  if (!isChannel.value || !active.value || threadRoute.value) return false;
  const { networkId, target } = active.value;
  const override = nicklistCollapse.override(networkId, target);
  if (override !== undefined) return !override;
  return settings.effective('look.layout.show_member_list');
});

function toggleChannels() {
  settings.setValue('look.layout.show_channel_list', !showChannels.value);
}

function toggleMembers() {
  if (!isChannel.value || !active.value) return;
  const { networkId, target } = active.value;
  // Pass the current visibility through as the new collapsed flag — it flips.
  nicklistCollapse.setCollapsed(networkId, target, !!showMembers.value);
}

// Forward stray clicks anywhere in the chat frame (topic bar, message list,
// member list, sidebar gutter, etc.) into the message input. The selector
// excludes anything genuinely interactive — buttons, links, form controls,
// and modal contents — and we bail if the user is in the middle of selecting
// text so we don't kill their selection.
function onChatClick(e: MouseEvent) {
  if (
    (e.target as Element).closest(
      'button, a, input, textarea, select, label, .modal, [contenteditable=true]',
    )
  )
    return;
  const sel = window.getSelection();
  if (sel && sel.toString().length > 0) return;
  messageInputRef.value?.focus();
}

const onJumpToMessage = useJumpToMessage({ pendingScrollId });

const router = useRouter();
const route = useRoute();

// Land on the system buffer instead of a blank "No messages yet." pane when
// nothing else is active (#355) — but not over the top of a deep link that
// hasn't resolved yet. See shouldOpenSystemBufferOnLoad for why the route half
// of that test is load-bearing.
//
// A watcher rather than a one-shot onMounted, because the interesting case
// arrives LATE: a stale bookmark declines this rule at mount (the URL names a
// buffer), then fails to resolve and drops the route back to `/` ten seconds
// later with nothing active. A one-shot never sees that, and desktop is left on
// the blank pane this rule exists to prevent.
//
// MUST stay below `route` above. `immediate: true` evaluates the getter
// synchronously inside watch(), and <script setup> preserves statement order —
// declared any earlier this throws a temporal-dead-zone ReferenceError during
// setup and the desktop shell never mounts at all. Neither vue-tsc (it cannot
// see through the closure) nor the suite (nothing mounts this component) catches
// it, so the ordering is load-bearing and invisible.
watch(
  () => [networks.activeKey, route.params.id] as const,
  () => {
    if (shouldOpenSystemBufferOnLoad(networks.activeKey, route.params.id)) {
      // The buffer left for the phone's list, if this window was just widened
      // from it (#1527); the system buffer otherwise.
      const left = networks.leftKey ? buffers.byKey(networks.leftKey) : null;
      if (left) buffers.activate(left.networkId, left.target);
      else {
        // Not a visit: without this the system buffer leads the quick switcher
        // after the first click away from it (#1634).
        useRecentBuffersStore().landOn(SYSTEM_KEY);
        buffers.activate(null, SYSTEM_KEY);
      }
    }
  },
  { immediate: true },
);
// Collapsed-only footer affordance: the settings cog normally lives on the
// LURKER sidebar row, but that whole list is unmounted when the sidebar is
// collapsed (BufferList v-if), so the rail offers the cog here instead (#355).
// The .catch matches BufferList's expanded-sidebar twin: router.onError does
// the actual recovery, this just keeps an aborted navigation from surfacing as
// an unhandled rejection.
function openSettings() {
  router.push('/settings').catch((err) => console.error('[DesktopChat] open settings failed', err));
}

// Admin panel entry (collapsed-rail twin of the BufferList header shield).
const showAdminEntry = computed(() => auth.isAdmin);
function openAdmin() {
  router.push('/admin').catch((err) => console.error('[DesktopChat] open admin failed', err));
}

// Collapsed-rail add-network (the expanded affordance is the LURKER header's +,
// which is unmounted with the sidebar).
function openAddNetwork() {
  networkEditor.open();
}
function closeNetworkForm() {
  networkEditor.close();
}

function editActiveNetwork() {
  const net = active.value?.network as Network | undefined;
  if (net) networkEditor.open(net);
}

// State-aware connect/disconnect for the server buffer header. See canDisconnect:
// "Disconnect" covers connected AND the in-flight states, because during a
// reconnect backoff Disconnect is the only thing that STOPS the loop — Reconnect
// tears the connection down and starts a fresh one (#785).
const serverConnectionState = computed(() => {
  if (!active.value || !isServerBuffer.value) return null;
  return networks.states[active.value.networkId]?.state ?? null;
});
const serverOffersDisconnect = computed(() => canDisconnect(serverConnectionState.value));
const serverConnectActionLabel = computed(() =>
  serverOffersDisconnect.value ? 'Disconnect' : 'Reconnect',
);
const serverConnectActionIcon = computed(() =>
  serverOffersDisconnect.value ? UnplugIcon : PlugIcon,
);
function toggleServerConnection() {
  if (!active.value) return;
  const id = active.value.networkId;
  // Fire-and-forget — the button's label is driven by networks.states so
  // success reflects itself. A refusal is said in the server buffer, which is
  // the buffer this button sits over.
  const wantsDisconnect = serverOffersDisconnect.value;
  const p = wantsDisconnect ? networks.disconnect(id) : networks.reconnect(id);
  p.catch((err) => connectionToggleFailed(id, wantsDisconnect, err));
}

useChatBootstrap({ onJump: onJumpToMessage });
</script>

<style scoped>
/* WeeChat-style frame: the sidebar runs full height on the left; the topic
   and input bars span the full width to the right of it; and the message
   list + nicklist sit between them.

   The sidebar and member-list columns are sized via CSS custom properties
   so the .sidebar-collapsed / .members-collapsed modifier classes can shrink
   either side to a 36px rail without touching the rest of the grid. */
.chat {
  --sidebar-w: 220px;
  --members-w: 180px;
  display: grid;
  --thread-w: 0px;
  grid-template-columns: var(--sidebar-w) 1fr var(--members-w) var(--thread-w);
  /* The 1px row owns the topic/messages divider as its own grid track,
     outside the scroll container. Putting the line inside .message-list
     (border-top, inset box-shadow) lets row backgrounds and hover states
     paint over it as content scrolls past — the line appears to be eaten
     by the scrolling rows. A dedicated row sits between the two children
     and nothing can paint on top of it. */
  grid-template-rows: auto auto 1fr auto auto;
  grid-template-areas:
    'sidebar topic    topic   thread'
    'sidebar divider  divider thread'
    'sidebar messages members thread'
    'sidebar status   status  thread'
    'sidebar input    input   thread';
  /* Height sized to the dynamic viewport. iOS scrolls the page
     naturally when the keyboard opens; the input row at the bottom
     stays visible above the keyboard, and the upper portion (sidebar,
     topic, older messages) scrolls off the top of the visible area.
     See issue #85. */
  height: 100dvh;
  overflow: hidden;
}
.chat.sidebar-collapsed {
  --sidebar-w: 36px;
}
/* Members column fully collapses — no rail. The reopen toggle lives in the
   topic bar on the right, so there's nothing to leave behind. */
.chat.members-collapsed {
  --members-w: 0px;
}
/* The thread panel (#1225): a fourth column bolted to the side, every row of
   the grid, so its head is level with the topic bar and its composer, at rest,
   with the main one (ThreadPanel's .thread-body). Zero-width (and unmounted)
   when no thread is up. */
.chat.thread-open {
  --thread-w: min(380px, 40vw);
}
/* System console has no member list — collapse the rail so the log pane
   spans the full content width instead of leaving an empty column. */
.chat.system-active {
  --members-w: 0px;
}
/* The status bar carries the separator border above the input, but it's hidden
   in the system buffer (no network state to show). Give the input its own top
   border there so it stays visually divided from the message list. */
.chat.system-active .input {
  border-top: 1px solid var(--border);
}
/* min-height/min-width 0 lets flex/scrolling children stay inside their row. */
.chat > * {
  min-width: 0;
  min-height: 0;
}

.sidebar {
  grid-area: sidebar;
  background: var(--buffer-bg);
  border-right: 1px solid var(--border);
  display: flex;
  flex-direction: column;
}
/* Pin the collapse toggle flush-left and the plus (add network) flush-right;
   the middle icons distribute evenly between them. Flex with space-between
   scales to any number of middle icons without re-tuning the column count.
   `padding: 1ch 12px 8px` (not the original symmetric 8px) makes the foot's
   top padding scale with the font the way the status bar's does — both have
   `padding-top: 1ch` — so the foot's top border lines up with the status
   bar's top border at any font size in the two-row wrapped state, and the
   top icon row sits the same `1ch` below its border as the status text does
   below its own. Bottom stays at 8px so the bottom row stays vertically
   centered with the input bar's text (whose box also has `padding: 8px`).
   flex-wrap so a large `look.font.size` setting (which scales icons but
   not the fixed 220px sidebar) wraps the rightmost icons to a second row
   inside the foot instead of overflowing into the input bar to the right
   (issue #64). */
.sidebar-foot {
  margin-top: auto;
  padding: 1ch var(--space-6) var(--space-4);
  border-top: 1px solid var(--buffer-border);
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-4);
  /* Match the input bar's line-height (1.4) — the body default of 1.55
     would leave the foot's content row visibly taller than the input's
     content row at the same font size. See the matching override on
     .status-bar. */
  line-height: 1.4;
}
/* When the icons wrap, swap to a 3-column grid so the six icons split
   evenly into 2 rows of 3 instead of the browser's natural "as many as fit
   then leftovers" packing (which lands at 5+1 or 4+2 at borderline fonts).
   Only kicks in when the foot is expanded — the collapsed rail's own
   flex-column override below takes precedence. */
.sidebar:not(.collapsed) .sidebar-foot.foot-wrapped {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  justify-items: center;
}
/* Collapsed rail: swap the foot to a vertical stack and center everything in
   the 36px column. The expand toggle sits at the top of the rail (.rail-toggle);
   the foot holds the stacked tool icons + settings cog. */
.sidebar.collapsed .sidebar-foot {
  flex-direction: column;
  padding: var(--space-4) 0;
  gap: var(--space-4);
  justify-content: flex-end;
}

.link {
  background: none;
  border: none;
  color: var(--accent);
  padding: 0 var(--space-2);
  cursor: pointer;
  font: inherit;
  text-decoration: none;
}
.link.is-active {
  color: var(--fg);
}
/* The Threads button's badge (#1225): the rail toggle's chip, anchored to the
   button's corner. */
.link.threads-btn {
  position: relative;
}
.link.threads-btn .hl-chip {
  position: absolute;
  top: -0.4em;
  right: -0.6em;
  padding: 0 var(--space-2);
  border-radius: var(--radius-pill);
  font-size: 0.75em;
  line-height: 1.5;
  color: var(--buffer-highlight);
  background: color-mix(in srgb, var(--buffer-highlight) 24%, var(--bg));
}
.link:hover {
  color: var(--fg);
}
/* On the sidebar the same buttons take the buffer list's colours, which are
   chosen for its background (look.color.buffer.bg), not the chat's. */
.sidebar .link {
  color: var(--buffer-accent);
}
.sidebar .link.is-active,
.sidebar .link:hover {
  color: var(--buffer-header);
}
/* The Activity bell while a highlight waits in some buffer (#1529): the
   colour its row has in the list, held under the pointer too. */
.sidebar .link.highlighted,
.sidebar .link.highlighted:hover {
  color: var(--buffer-highlight);
}
/* Disabled topic-bar link (e.g. Join channel while the network is disconnected):
   dimmed and non-interactive, and it must not brighten on hover. */
.link:disabled {
  opacity: 0.35;
  cursor: default;
}
.link:disabled:hover {
  color: var(--accent);
}
/* Expand control at the top of the collapsed rail — the in-list collapse
   button is unmounted with the channel list, so this brings it back up top.
   Mirrors the LURKER header it stands in for so its bottom rule lines up with
   the topic divider: full-rail width, the same var(--space-4) block padding,
   and the icon in a normal line box (not flex — that sized to the glyph, ~1em,
   leaving the rule too high; text-align keeps the headers' line-height box). */
.rail-toggle {
  align-self: stretch;
  text-align: center;
  padding: var(--space-4) 0;
  border-bottom: 1px solid var(--buffer-border);
  /* Anchors .hl-chip only — the chip is positioned so it stays OUT of the line
     box, which is what keeps the rule below aligned with the topic divider. */
  position: relative;
}
/* Highlight total for the list this button reveals. Colored text on a tint of
   the same var rather than a solid fill: --buffer-highlight is user-themeable
   (look.color.buffer.highlight), so any fixed label color could land on an
   unreadable pairing. The tint tracks whatever they picked and the text keeps
   its own contrast against it.

   Mixed against --bg, not transparent: the chip sits over the chevron, and a
   see-through wash let the glyph ghost through the pill where they overlap at
   larger font sizes. An opaque tint covers it cleanly while staying light
   enough to keep the colored text legible. */
.rail-toggle .hl-chip {
  position: absolute;
  top: var(--space-1);
  right: var(--space-1);
  padding: 0 var(--space-2);
  border-radius: var(--radius-pill);
  font-size: 0.75em;
  line-height: 1.5;
  color: var(--buffer-highlight);
  background: color-mix(in srgb, var(--buffer-highlight) 24%, var(--bg));
}
/* The global `button:hover` repaints border-color to --accent, which would
   recolor the bottom rule on hover. Pin it back to the list's line colour, the
   one the rule has at rest (.rail-toggle above) — and keep it a
   real border (not a box-shadow) so the rule's 1px keeps the toggle the same
   height as the LURKER header / topic bar it lines up with. Specificity here
   (0,3,0) beats the global `button:hover:not(:disabled)` (0,2,1). */
.rail-toggle:hover:not(:disabled) {
  border-color: var(--buffer-border);
}

.topic {
  grid-area: topic;
  background: var(--header-bg);
  padding: var(--space-4) var(--space-6);
  display: flex;
  align-items: baseline;
  gap: var(--space-4);
  white-space: nowrap;
  overflow: hidden;
}
/* Back/forward history controls (#411), anchored at the far left of the bar,
   left of the buffer title. Same accent icon buttons as the rest of the bar;
   disabled (dimmed, non-interactive) when there's nowhere to go that way. */
.topic-nav {
  display: flex;
  align-items: baseline;
  /* Match .topic-actions' gap so the back/forward pair is spaced like every
     other button pair in the bar, not tighter. */
  gap: var(--space-4);
  flex-shrink: 0;
}
.nav-btn:disabled {
  opacity: 0.35;
  cursor: default;
}
.nav-btn:disabled:hover {
  color: var(--accent);
}
.topic-divider {
  grid-area: divider;
  background: var(--border);
  height: 1px;
}
.topic .buffer {
  color: var(--accent);
}
.topic .topic-text {
  color: var(--header-fg);
  text-overflow: ellipsis;
  overflow: hidden;
  background: none;
  border: none;
  padding: 0;
  margin: 0;
  font: inherit;
  text-align: left;
  white-space: nowrap;
  min-width: 0;
}
/* Hover/click affordances belong to the clickable channel-topic BUTTON only;
   the DM identity renders as a static span sharing the layout styles above. */
button.topic-text {
  cursor: pointer;
}
button.topic-text:hover {
  color: var(--fg);
}
button.topic-text:focus-visible {
  outline: 1px solid var(--accent);
  outline-offset: 2px;
}

/* These selectors place the root elements of the imported components. Through
   :deep(), so they match on THIS component's attribute on `.chat`, not on the
   child's root carrying it: Vue gives a child's root the parent's scoped
   attribute only when the child has a single root, and MessageList's template
   has a second conditional root (its ignore modal), so a bare `.message-list`
   here never matched. The list still landed in the right cell for years because
   grid auto-placement fills the first empty cell, which in a three-column grid
   was `messages` — until the thread column (#1225) added an empty, zero-width
   cell ahead of it and the list vanished into that. */
.chat > :deep(.message-list) {
  grid-area: messages;
}
/* Over the top of the messages, not a row of its own: it has no height. */
.chat > .connection-slot {
  grid-area: messages;
}
.chat > :deep(.members) {
  grid-area: members;
  border-left: 1px solid var(--border);
}
.chat > :deep(.thread-panel) {
  grid-area: thread;
  border-left: 1px solid var(--border);
}
.chat > :deep(.status-bar) {
  grid-area: status;
}
.chat > :deep(.input) {
  grid-area: input;
}

/* Two-group layout for the topic bar: .topic-meta (name + topic text, spaced
   by the same distance the name sits from the forward button — wider than the
   1ch bar convention to give the name and topic breathing room now that the │
   divider is gone) sits left,
   .topic-actions (buffer/network/channel buttons) sits right.
   .topic uses justify-content:space-between to split them. .topic-meta
   shrinks first via min-width:0 + topic-text ellipsis, so the action
   cluster stays anchored to the right edge. */
.topic-meta {
  display: flex;
  align-items: baseline;
  /* What separates the forward button from the name: .topic's gap plus the
     button's own side padding (.link). */
  gap: calc(var(--space-4) + var(--space-2));
  /* flex:1 so the meta absorbs the free space and keeps the action cluster
     anchored to the right edge; min-width:0 lets the topic text ellipsis. */
  flex: 1;
  min-width: 0;
  overflow: hidden;
}
.topic-actions {
  display: flex;
  align-items: baseline;
  gap: var(--space-4);
  flex-shrink: 0;
}
.topic .member-count {
  color: var(--header-fg);
  font-variant-numeric: tabular-nums;
}
</style>
