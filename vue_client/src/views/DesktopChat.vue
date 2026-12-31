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
    }"
    @click="onChatClick"
  >
    <aside class="sidebar" :class="{ collapsed: !showChannels }">
      <BufferList v-if="showChannels" />
      <!-- Carries the total of the hidden rows' highlight badges (#636). -->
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
        <!-- The LURKER header that holds Settings and Add network (#411) is
             unmounted while collapsed. -->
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

    <!-- Always rendered, so back/forward (#411) exist before any buffer is selected. -->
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
          <!-- A DM's pseudo-topic is ident@host; auto-linking it would make the host
               a bogus link. -->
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
          <!-- The server buffer has no per-buffer search or activity scope. -->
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
    <!-- With the list showing too: the LURKER row's status light does not say
         why lines typed now sit dimmed. -->
    <ConnectionBanner class="connection-slot" />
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
    <!-- Stays on the channel it was opened for, not the active buffer; keyed so
         another channel starts fresh. -->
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
    <!-- After the profile modal so it lands on top of it: AppModal's z-index is
         fixed, so DOM order breaks the tie. -->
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
import BufferList from '../components/buffers/BufferList.vue';
import MessageList from '../components/messages/MessageList.vue';
import BufferStatusIcons from '../components/buffers/BufferStatusIcons.vue';
import MessageInput from '../components/composer/MessageInput.vue';
import MemberList from '../components/buffers/MemberList.vue';
import StatusBar from '../components/composer/StatusBar.vue';
import NetworkForm from '../components/NetworkForm.vue';
import HighlightsModal from '../components/modals/HighlightsModal.vue';
import BookmarksModal from '../components/modals/BookmarksModal.vue';
import LinkedText from '../components/messages/LinkedText.vue';
import ChannelModal from '../components/modals/ChannelModal.vue';
import BufferSettingsModal from '../components/modals/BufferSettingsModal.vue';
import { useBufferSettingsModal } from '../composables/useBufferSettingsModal.js';
import { useChannelModal } from '../composables/useChannelModal.js';
import ChannelListModal from '../components/modals/ChannelListModal.vue';
import JoinChannelModal from '../components/modals/JoinChannelModal.vue';
import RecentUploadsModal from '../components/modals/RecentUploadsModal.vue';
import AccountLimitsModal from '../components/modals/AccountLimitsModal.vue';
import { useAccountLimits } from '../composables/useAccountLimits.js';
import DccButton from '../components/DccButton.vue';
import { dccChatPeer, isDccChatTarget } from '../../../shared/channels.js';
import QuickSwitcher from '../components/QuickSwitcher.vue';
import SearchModal from '../components/modals/SearchModal.vue';
import KeyboardHelpModal from '../components/modals/KeyboardHelpModal.vue';
import NickNoteModal from '../components/modals/NickNoteModal.vue';
import CategoryNameModal from '../components/modals/CategoryNameModal.vue';
import ReactModal from '../components/modals/ReactModal.vue';
import DeleteMessageModal from '../components/modals/DeleteMessageModal.vue';
import UserProfileModal from '../components/modals/UserProfileModal.vue';
import MediaViewerModal from '../components/modals/MediaViewerModal.vue';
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
import ProfileEditorModal from '../components/modals/ProfileEditorModal.vue';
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
// Opens the WebSocket (registers onMounted); the return value is unused here (#355).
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

// Left as refs, not reactive(), to match MobileChat's template.
const hlChip = useHighlightChip();
// The chip is aria-hidden; screen readers get the count from this title.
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
const bufferSettingsModal = useBufferSettingsModal();
// Its open state is module-level and would otherwise survive into the next
// session's mount.
onBeforeUnmount(() => channelModal.close());
onBeforeUnmount(() => bufferSettingsModal.close());
const showUploads = ref(false);
const showSwitcher = ref(false);
const showKbdHelp = ref(false);
const pendingScrollId = ref<number | null>(null);

const { showSearch, showHighlights, searchScope, highlightScope, openSearch, openHighlights } =
  useBufferSearchScope();
const messageInputRef = ref<{ focus: () => void } | null>(null);
const messageListRef = ref<{ scrollByPage: (dir: number) => void } | null>(null);

// Type-ahead must not steal focus from a modal's own fields.
const anyModalOpen = computed(
  () =>
    networkEditor.isOpen ||
    limits.isOpen ||
    showHighlights.value ||
    showBookmarks.value ||
    !!channelModal.current.value ||
    !!bufferSettingsModal.current.value ||
    channelListModal.isOpen ||
    joinChannelModal.isOpen ||
    viewer.isOpen ||
    showUploads.value ||
    dcc.panelOpen ||
    showSwitcher.value ||
    showSearch.value ||
    showKbdHelp.value ||
    // Focus can sit on a button, where a typed key would reach the composer.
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

// At large font sizes the foot icons wrap unevenly (5+1, 4+2); `.foot-wrapped`
// swaps in a 3-column grid. The class is cleared before measuring so offsetTop
// reads the flex layout, and stays off while collapsed, where the rail is a column.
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
// The flag is cleared on collapse, so re-measure on expand.
watch(showChannels, async (open) => {
  if (!open) return;
  await nextTick();
  void measureFootWrap();
});
onMounted(measureFootWrap);

const isDmHeader = computed(() => {
  if (!active.value) return false;
  if (isChannel.value || isServerBuffer.value) return false;
  return true;
});
function openDmProfile() {
  if (!active.value) return;
  whois.openViewer(active.value.networkId, active.value.target);
}
const dmNoteLabel = computed(() =>
  active.value && nickNotes.hasNote(active.value.networkId, active.value.target)
    ? 'Edit note'
    : 'Add note',
);
function openDmNote() {
  if (!active.value) return;
  nickNotes.openEditor(active.value.networkId, active.value.target);
}
// A `=nick` DCC chat's peer is the nick; from a secure chat's buffer the file
// goes secure too (#1085, #1157).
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

// The buffer whose standing facts sit by its name in the topic bar (#422).
const statusBuf = computed((): Buffer | null => {
  const buf = activeBuf.value as Buffer | null;
  return buf && (buf.kind === 'channel' || buf.kind === 'dm') ? buf : null;
});

const memberCount = computed(() => {
  if (!isChannel.value) return null;
  const buf = activeBuf.value as Buffer | null;
  // Unknown until the full list has arrived (lurker#1292): members pieced
  // together from joins are not the room's size.
  if (buf?.membersKnown !== 'full') return null;
  return buf.members?.length ?? null;
});

// A per-channel override (true = collapsed) wins over the global
// look.layout.show_member_list default.
const showMembers = computed(() => {
  if (!isChannel.value || !active.value) return false;
  const override = nicklistCollapse.override((activeBuf.value as Buffer | null)?.id);
  if (override !== undefined) return !override;
  return settings.effective('look.layout.show_member_list');
});

function toggleChannels() {
  settings.setValue('look.layout.show_channel_list', !showChannels.value);
}

function toggleMembers() {
  if (!isChannel.value || !active.value) return;
  const { networkId, target } = active.value;
  // The current visibility is the new collapsed flag.
  nicklistCollapse.setCollapsed(
    { id: (activeBuf.value as Buffer | null)?.id, networkId, target },
    !!showMembers.value,
  );
}

// Stray clicks in the chat frame focus the message input, except on
// interactive elements and modals, or while text is selected: focusing would
// clear the selection.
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

// Lands on the system buffer when nothing is active (#355), but not over a
// deep link that has not resolved yet.
// A watcher, not onMounted: a stale bookmark fails to resolve later and drops
// the route back to `/` with nothing active.
// Must stay below `route`: `immediate: true` runs the getter synchronously,
// so declared earlier it throws a temporal-dead-zone ReferenceError in setup,
// which neither vue-tsc nor the tests catch.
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
// The sidebar's settings cog is unmounted while the sidebar is collapsed, so
// the rail has its own (#355). router.onError does the recovery; the .catch
// keeps an aborted navigation from being an unhandled rejection.
function openSettings() {
  router.push('/settings').catch((err) => console.error('[DesktopChat] open settings failed', err));
}

const showAdminEntry = computed(() => auth.isAdmin);
function openAdmin() {
  router.push('/admin').catch((err) => console.error('[DesktopChat] open admin failed', err));
}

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

// Disconnect covers the in-flight states too: during a reconnect backoff it is
// the only thing that stops the loop (#785).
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
  // The label follows networks.states; a refusal is reported in the server buffer.
  const wantsDisconnect = serverOffersDisconnect.value;
  const p = wantsDisconnect ? networks.disconnect(id) : networks.reconnect(id);
  p.catch((err) => connectionToggleFailed(id, wantsDisconnect, err));
}

useChatBootstrap({ onJump: onJumpToMessage });
</script>

<style scoped>
.chat {
  --sidebar-w: 220px;
  --members-w: 180px;
  display: grid;
  grid-template-columns: var(--sidebar-w) 1fr var(--members-w);
  /* The divider is its own 1px grid track: a line inside .message-list gets
     painted over by row backgrounds and hover states as content scrolls. */
  grid-template-rows: auto auto 1fr auto auto;
  grid-template-areas:
    'sidebar topic    topic'
    'sidebar divider  divider'
    'sidebar messages members'
    'sidebar status   status'
    'sidebar input    input';
  /* Dynamic viewport height keeps the input row above the iOS keyboard (#85). */
  height: 100dvh;
  overflow: hidden;
}
.chat.sidebar-collapsed {
  --sidebar-w: 36px;
}
.chat.members-collapsed {
  --members-w: 0px;
}
.chat.system-active {
  --members-w: 0px;
}
/* The status bar carries the border above the input and is hidden in the
   system buffer. */
.chat.system-active .input {
  border-top: 1px solid var(--border);
}
/* Lets flex/scrolling children stay inside their row. */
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
/* padding-top is 1ch like the status bar's, so when the icons wrap to two rows
   the two top borders line up at any font size. Wraps because look.font.size
   scales the icons but not the fixed-width sidebar (#64). */
.sidebar-foot {
  margin-top: auto;
  padding: 1ch var(--space-6) var(--space-4);
  border-top: 1px solid var(--buffer-border);
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-4);
  /* Matches the input bar's line-height so the two rows are the same height. */
  line-height: 1.4;
}
/* Wrapped icons split into even rows of 3 instead of the browser's 5+1 or 4+2. */
.sidebar:not(.collapsed) .sidebar-foot.foot-wrapped {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  justify-items: center;
}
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
.link:hover {
  color: var(--fg);
}
/* On the sidebar the buttons take the buffer list's colours, which are chosen
   for its background. */
.sidebar .link {
  color: var(--buffer-accent);
}
.sidebar .link.is-active,
.sidebar .link:hover {
  color: var(--buffer-header);
}
/* The Activity bell while a highlight waits in some buffer (#1529). */
.sidebar .link.highlighted,
.sidebar .link.highlighted:hover {
  color: var(--buffer-highlight);
}
.link:disabled {
  opacity: 0.35;
  cursor: default;
}
.link:disabled:hover {
  color: var(--accent);
}
/* Stands in for the LURKER header, so its bottom rule lines up with the topic
   divider: same block padding, and a normal line box rather than flex, which
   sizes to the glyph. */
.rail-toggle {
  align-self: stretch;
  text-align: center;
  padding: var(--space-4) 0;
  border-bottom: 1px solid var(--buffer-border);
  /* Anchors .hl-chip, which is positioned to stay out of the line box. */
  position: relative;
}
/* A tint of the user-themeable --buffer-highlight, so the text keeps contrast
   with any pick. Mixed against --bg, not transparent: the chevron under the
   chip would show through. */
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
/* Undoes the global button:hover border-color on the bottom rule; :not(:disabled)
   is there to out-rank it. A real border, not a box-shadow, so the toggle keeps
   the LURKER header's height. */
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
.topic-nav {
  display: flex;
  align-items: baseline;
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
/* Only the channel-topic button is clickable; the DM identity is a static
   span with the same class. */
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

/* Through :deep(): Vue gives a child's root the parent's scoped attribute only
   when the child has a single root, and MessageList has a second conditional
   root, so a bare `.message-list` never matches. Grid auto-placement fills the
   same cell only while no cell ahead of it is empty. */
.chat > :deep(.message-list) {
  grid-area: messages;
}
/* Over the top of the messages; it has no height of its own. */
.chat > .connection-slot {
  grid-area: messages;
}
.chat > :deep(.members) {
  grid-area: members;
  border-left: 1px solid var(--border);
}
.chat > :deep(.status-bar) {
  grid-area: status;
}
.chat > :deep(.input) {
  grid-area: input;
}

.topic-meta {
  display: flex;
  align-items: baseline;
  /* The distance from the forward button to the name: .topic's gap plus
     .link's side padding. */
  gap: calc(var(--space-4) + var(--space-2));
  /* Absorbs the free space and shrinks first, so the action cluster stays at
     the right edge. */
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
