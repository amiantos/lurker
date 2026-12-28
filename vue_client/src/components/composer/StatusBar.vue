<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<template>
  <div v-if="active" class="status-bar">
    <div class="bar" :class="{ compact }">
      <div class="bar-main">
        <span v-if="!compact && clock" class="seg clock">{{ clock }}</span>
        <span class="seg buffer"
          ><template v-if="targetLabel"
            ><span v-if="networkLabel" class="net">{{ networkLabel }}/</span
            ><span class="name">{{ targetLabel }}</span></template
          ><span v-else class="name">{{ networkLabel }}</span
          ><span v-if="modeSuffix && !compact" class="modes">{{ modeSuffix }}</span></span
        >
        <!-- v-text, not inline text: a formatter newline would render as a stray
             space after the `|` separator. -->
        <button
          v-if="unreadAnchor"
          class="seg jump-unread"
          type="button"
          v-text="jumpUnreadLabel"
          @click="onJumpToUnread"
        ></button>
        <button
          v-if="showPresent"
          class="seg return-present"
          type="button"
          v-text="returnPresentLabel"
          @click="onReturnToPresent"
        ></button>
        <span v-if="peerStatusLabel" class="seg peer-status" :class="peerStatusClass">{{
          peerStatusLabel
        }}</span>
        <!-- Stays up for the whole TLS session (#1157): the connected line that
             named the cipher scrolls away. -->
        <span
          v-if="dccChatSecure"
          class="seg secure"
          role="img"
          aria-label="Secure DCC chat"
          title="Secure DCC chat: this session is over TLS"
          ><LockIcon aria-hidden="true" /><span v-if="!compact">secure</span></span
        >
        <span v-if="lagLabel && !compact" class="seg lag" :class="lagClass">{{ lagLabel }}</span>
        <span v-if="uploadLabel" class="seg upload" :class="{ failed: uploads.failedAt }">{{
          uploadLabel
        }}</span>
        <!-- In-flight DCC with this DM's nick (#1085). Offers are toasts, not this. -->
        <button
          v-if="dccSegment"
          class="seg dcc"
          :class="dccSegment.tone"
          type="button"
          :title="dccSegment.title"
          @click="dcc.open()"
        >
          <component :is="dccSegment.icon" /><span
            v-if="dccSegment.name"
            class="dcc-name"
            v-text="dccSegment.name"
          ></span
          ><span class="dcc-status" v-text="dccSegment.status"></span
          ><span v-if="dccSegment.more" class="dcc-more" v-text="dccSegment.more"></span>
        </button>
        <span v-if="splitLabel" class="seg split" :class="splitClass">{{ splitLabel }}</span>
        <span v-if="typingSegments.length" class="seg typing"
          ><KeyboardIcon role="img" aria-label="Typing"><title>Typing</title></KeyboardIcon>
          <template v-for="(seg, i) in typingSegments" :key="i"
            ><span :style="seg.color ? { color: seg.color } : null">{{ seg.text }}</span></template
          ></span
        >
        <!-- @mousedown.prevent keeps the composer focused. Last, because it takes
             whatever width the bar has left (#993). -->
        <span
          v-if="pendingReply"
          class="seg reply"
          :title="`Replying to ${pendingReply.self ? 'yourself' : pendingReply.nick} — Escape to cancel`"
          ><span class="reply-body"
            ><MessageSquareReplyIcon role="img" aria-label="Replying to" /><span
              class="reply-label"
              >{{ compact ? '' : 'replying to' }}</span
            ><span v-if="pendingReply.self" class="reply-self">yourself</span
            ><NickRef v-else :nick="pendingReply.nick" /><span class="reply-excerpt">{{
              pendingReplyExcerpt ? `: ${pendingReplyExcerpt}` : ''
            }}</span
            ><button
              type="button"
              class="reply-cancel"
              aria-label="Cancel reply"
              title="Cancel reply"
              @mousedown.prevent
              @click="cancelComposerReply"
            >
              <XIcon /></button></span
        ></span>
      </div>
      <div class="bar-tools">
        <!-- @mousedown.prevent: the menu is an in-app panel, so the composer keeps
             focus and the soft keyboard stays up. -->
        <button
          ref="uploadMenuBtnEl"
          type="button"
          class="tool-btn"
          :class="{ on: overlay.uploadMenuOpen }"
          :disabled="!sendable"
          :title="auth.canUpload ? 'attach a file' : auth.uploadsOffTitle"
          :aria-label="auth.canUpload ? 'attach a file' : auth.uploadsOffTitle"
          :aria-expanded="overlay.uploadMenuOpen"
          @mousedown.prevent
          @click="onToggleUploadMenu"
        >
          <PaperclipIcon />
        </button>
        <!-- @mousedown.prevent keeps the composer focused and the iOS keyboard up:
             the picker is an in-app overlay, not a native sheet. -->
        <button
          v-if="showFormatButton"
          type="button"
          class="tool-btn"
          :disabled="!sendable"
          title="Colors and formatting"
          aria-label="Colors and formatting"
          @mousedown.prevent
          @click="onToggleColorPicker"
        >
          <PaletteIcon />
        </button>
        <button
          v-if="showEmojiButton"
          type="button"
          class="tool-btn"
          :class="{ on: overlay.emojiPanelOpen }"
          :disabled="!sendable"
          title="Emoji"
          aria-label="Emoji"
          :aria-expanded="overlay.emojiPanelOpen"
          @mousedown.prevent
          @click="onToggleEmojiPanel"
        >
          <SmileIcon />
        </button>
      </div>
    </div>
    <SuggestionStrip
      v-show="overlay.nickOpen"
      :items="overlay.nickItems"
      :key-for="nickKeyFor"
      :active-index="overlay.nickActiveIndex"
      @select="onNickStripSelect"
      @hover="setNickActive"
    >
      <template #chip="{ item }">
        <span :style="item.color ? { color: item.color } : null">{{ item.nick }}</span>
      </template>
    </SuggestionStrip>
    <SuggestionStrip
      v-show="overlay.emojiOpen"
      :items="overlay.emojiItems"
      :key-for="emojiKeyFor"
      :active-index="overlay.emojiActiveIndex"
      @select="selectEmoji"
      @hover="setEmojiActive"
    >
      <template #chip="{ item }">
        <span class="emoji-glyph">{{ item.emoji }}</span>
        <span class="emoji-name">:{{ item.name }}:</span>
      </template>
    </SuggestionStrip>
    <MircColorPicker
      v-if="overlay.colorPickerOpen"
      :open="overlay.colorPickerOpen"
      @apply="applyColor"
      @style="applyStyle"
      @reset="resetColor"
      @close="closeColorPicker"
    />
    <!-- v-if, not v-show: each opening starts from an empty search, or from
         the one /emoji asked for. v-show: a suggestion strip lies over the
         bar, where a phone-width panel would cover it. -->
    <EmojiPanel
      v-if="overlay.emojiPanelOpen"
      v-show="!overlay.nickOpen && !overlay.emojiOpen"
      :key="overlay.emojiPanelOpens"
      :query="overlay.emojiPanelQuery"
      @close="dismissEmojiPanel"
    />
    <!-- v-if, not v-show: the menu refetches favourites on mount. -->
    <UploadMenu
      v-if="overlay.uploadMenuOpen"
      :ignore="[uploadMenuBtnEl]"
      @close="setUploadMenuOpen(false)"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, ref, onMounted, onBeforeUnmount } from 'vue';
import { useNetworksStore } from '../../stores/networks.js';
import { useBuffersStore } from '../../stores/buffers.js';
import { useSettingsStore } from '../../stores/settings.js';
import { useUploadsStore } from '../../stores/uploads.js';
import { inFlight, percentReceived, useDccStore } from '../../stores/dcc.js';
import { isXdccPlaceholder } from '../../../../shared/xdcc.js';
import { useIgnoresStore } from '../../stores/ignores.js';
import { useAuthStore } from '../../stores/auth.js';
import { useAccountLimits } from '../../composables/useAccountLimits.js';
import { useNickColors } from '../../composables/useNickColors.js';
import {
  useScrollState,
  requestScrollToBottom,
  requestScrollToUnread,
} from '../../composables/useScrollState.js';
import { useComposing } from '../../composables/useComposing.js';
import { splitGateFor } from '../../utils/messageSplit.js';
import { formatTimestamp } from '../../utils/timestamp.js';
import { isPeerOffline, isPeerAway } from '../../utils/peerPresence.js';
import SuggestionStrip from '../pickers/SuggestionStrip.vue';
import MircColorPicker from '../pickers/MircColorPicker.vue';
import EmojiPanel from '../pickers/EmojiPanel.vue';
import UploadMenu from './UploadMenu.vue';
import {
  useComposerOverlay,
  selectNick,
  selectEmoji,
  setEmojiActive,
  setNickActive,
  applyColor,
  applyStyle,
  resetColor,
  closeColorPicker,
  setColorPickerOpen,
  setUploadMenuOpen,
  setEmojiPanelOpen,
  dismissEmojiPanel,
  cancelComposerReply,
  type NickStripItem,
} from '../../composables/useComposerOverlay.js';
import { useRepliesStore } from '../../stores/replies.js';
import { replyExcerpt } from '../../utils/replyText.js';
import NickRef from '../messages/NickRef.vue';
import type { EmojiMatch } from '../../utils/emojiData.js';
import { dccChatPeer, isChannelTarget, isDccChatTarget } from '../../../../shared/channels.js';
import {
  ArrowDownIcon,
  ArrowUpIcon,
  KeyboardIcon,
  LockIcon,
  MessageSquareReplyIcon,
  PaletteIcon,
  PaperclipIcon,
  SmileIcon,
  XIcon,
} from '@lucide/vue';
import type { LucideIcon } from '@lucide/vue';

const props = withDefaults(
  defineProps<{
    // Mobile mode: drops the clock and lag segments.
    compact?: boolean;
  }>(),
  { compact: false },
);

const networks = useNetworksStore();
const buffers = useBuffersStore();
const settings = useSettingsStore();
const uploads = useUploadsStore();
const ignores = useIgnoresStore();
const auth = useAuthStore();
const limits = useAccountLimits();
const nickColors = useNickColors();
const composing = useComposing();

// SPLIT at 2 chunks, FLOOD (n) at 3+. On a multiline network `composing.chunks`
// is the batch (message) count (#381).
const splitLabel = computed(() => {
  if (composing.multiline) {
    return composing.chunks <= 1 ? 'MULTILINE' : `MULTILINE ×${composing.chunks}`;
  }
  if (composing.chunks <= 1) return '';
  if (composing.isAction) return 'ACTION TOO LONG';
  return composing.chunks >= 3 ? `FLOOD (${composing.chunks})` : 'SPLIT';
});
// Severity is whether the send will be interrupted, not length (#578). Actions
// never split; they are refused. splitGateFor is the composer's own gate, so the
// chip and the toast cannot disagree.
const splitClass = computed(() => {
  if (composing.chunks <= 1) return '';
  if (composing.isAction) return 'bad';
  const gate = splitGateFor({
    count: composing.chunks,
    allowSplit: !!settings.effective('chat.allow_split_messages'),
    confirmed: false,
    typedLines: composing.typedLines,
  });
  if (gate === 'send') return '';
  return gate === 'upload' ? 'bad' : 'warn';
});

// A percentage appears only where one is measurable: the browser leg, and the
// provider send when the driver can count bytes (#545).
const uploadLabel = computed(() => {
  const cur = uploads.current;
  if (cur) {
    if (cur.phase === 'uploading') return `Uploading: ${cur.progress}%`;
    if (cur.phase === 'sending') {
      const where = cur.destination ? `Sending to ${cur.destination}` : 'Sending';
      return cur.sentPercent == null ? `${where}…` : `${where}… ${cur.sentPercent}%`;
    }
    return 'Processing…';
  }
  if (uploads.failedAt) {
    return uploads.failedMessage ? `Upload failed — ${uploads.failedMessage}` : 'Upload failed';
  }
  return '';
});
const { newBelow, stuckToBottom, unreadAnchor } = useScrollState();

const active = computed(() => networks.activeBuffer);
const dcc = useDccStore();

// For a DM: the transfer moving with that nick, or the one asked for, or how
// many packs wait in the queue (#1085).
interface DccSegment {
  name: string;
  status: string;
  more: string;
  title: string;
  tone: string;
  icon: LucideIcon;
}
const dccSegment = computed((): DccSegment | null => {
  const a = active.value;
  if (!a || isChannelTarget(a.target) || isDccChatTarget(a.target) || a.target.startsWith(':')) {
    return null;
  }
  // findDm is the rule for matching a nick to its buffer.
  const mine = dcc.transfers.filter(
    (t) =>
      t.network_id === a.networkId &&
      inFlight(t) &&
      buffers.findDm(a.networkId, t.peer_nick)?.target === a.target,
  );
  if (!mine.length) return null;
  const queued = mine.filter((t) => t.state === 'queued').length;
  const more = queued ? `· ${queued} queued` : '';
  const out = mine.find((t) => t.state !== 'queued');
  const icon = out?.direction === 'send' ? ArrowUpIcon : ArrowDownIcon;
  if (!out) {
    return {
      name: '',
      status: `${queued} queued`,
      more: '',
      title: 'XDCC queue',
      tone: 'muted',
      icon,
    };
  }
  const name = isXdccPlaceholder(out.filename, out.pack) ? `#${out.pack}` : out.filename;
  const lead = props.compact ? '' : name;
  const seg = { more, title: name, tone: '', icon };
  if (out.state === 'requested') {
    const what = out.bot_acked_at ? "in the bot's queue" : 'asked';
    // The pack number is the subject here, so compact keeps it.
    return { ...seg, name, status: what, tone: out.bot_acked_at ? 'warn' : '' };
  }
  if (out.state === 'offered') return { ...seg, name: lead, status: 'offered' };
  if (out.state === 'connecting') return { ...seg, name: lead, status: 'connecting' };
  return { ...seg, name: lead, status: `${percentReceived(out)}%` };
});
const replies = useRepliesStore();
const pendingReply = computed(() => replies.forKey(networks.activeKey));
const pendingReplyExcerpt = computed(() =>
  pendingReply.value ? replyExcerpt(pendingReply.value.text) : '',
);
const buffer = computed(() => (networks.activeKey ? buffers.byKey(networks.activeKey) : null));
const isServerBuffer = computed(() => !!active.value?.target?.startsWith(':server:'));
const sendable = computed(() => !!active.value && !isServerBuffer.value && !auth.isPaused);
const showFormatButton = computed(() => settings.effective('input.show_format_button') === true);
const showEmojiButton = computed(() => settings.effective('input.show_emoji_button') === true);

const overlay = useComposerOverlay();
const emojiKeyFor = (m: EmojiMatch): string => m.name;
const nickKeyFor = (item: NickStripItem): string => item.nick.toLowerCase();
const onNickStripSelect = (item: NickStripItem): void => selectNick(item.nick);

const isChannel = computed(() => isChannelTarget(active.value?.target));

const networkLabel = computed(() => {
  const a = active.value;
  return a?.network?.name || '';
});

const targetLabel = computed(() => {
  const a = active.value;
  if (!a) return '';
  if (isServerBuffer.value) return '';
  return a.target;
});

const modeSuffix = computed(() => {
  if (!isChannel.value) return '';
  const m = buffer.value?.modes;
  return m ? `(+${m})` : '';
});

const isDmBuffer = computed(
  () =>
    !!active.value?.target &&
    !isChannelTarget(active.value.target) &&
    !active.value.target.startsWith(':server:'),
);
const peerForActive = computed(() => {
  if (!isDmBuffer.value) return null;
  const a = active.value;
  if (!a) return null;
  return networks.peerFor(a.networkId, a.target);
});
// A `=nick` DCC chat has no IRC presence (peerFor returns null for it); what
// matters is whether a session is live. The session is independent of the IRC
// link, so this reads the DCC state, never the network's.
const dccChatDown = computed(() => {
  const a = active.value;
  if (!a || !isDccChatTarget(a.target)) return false;
  return !networks.isDccChatLive(a.networkId, a.target);
});
// Live only: a dead secure chat is covered by the "not connected" line.
const dccChatSecure = computed(() => {
  const a = active.value;
  if (!a || !isDccChatTarget(a.target)) return false;
  return networks.isDccChatSecure(a.networkId, a.target);
});
const peerStatusLabel = computed(() => {
  if (dccChatDown.value) {
    const a = active.value!;
    const peer = dccChatPeer(a.target);
    // Suggest a secure re-offer (#1157): `/dcc chat` alone would start the next
    // one in the clear.
    return networks.wasDccChatSecure(a.networkId, a.target)
      ? `Secure DCC chat with ${peer} is not connected — /dcc chat -secure ${peer} to start a new one`
      : `DCC chat with ${peer} is not connected — /dcc chat ${peer} to start a new one`;
  }
  const peer = peerForActive.value;
  if (!peer) return '';
  const a = active.value;
  if (!a) return '';
  if (isPeerOffline(peer)) return `${a.target} is offline`;
  if (isPeerAway(peer)) {
    return peer.awayMessage ? `${a.target} is away: ${peer.awayMessage}` : `${a.target} is away`;
  }
  return '';
});
const peerStatusClass = computed(() => {
  if (dccChatDown.value) return 'offline';
  const peer = peerForActive.value;
  if (!peer) return '';
  return isPeerOffline(peer) ? 'offline' : 'away';
});

const typingNicks = computed(() => {
  const t = buffer.value?.typing;
  if (!t) return [];
  const networkId = active.value?.networkId;
  // The map is keyed by lowercased nick; render the display nick from the entry.
  if (!networkId) return Object.values(t).map((entry) => entry.nick);
  return Object.values(t)
    .filter((entry) => !ignores.isIgnored(networkId, entry.nick, entry.userhost ?? ''))
    .map((entry) => entry.nick);
});

function nickSeg(nick: string): { text: string; color: string | null } {
  return { text: nick, color: nickColors.color(nick, active.value?.networkId) };
}

const sep = (s: string): { text: string; color: null } => ({ text: s, color: null });
const typingSegments = computed(() => {
  const list = typingNicks.value;
  if (list.length === 0) return [];
  if (list.length === 1) return [nickSeg(list[0])];
  if (list.length === 2) return [nickSeg(list[0]), sep(', '), nickSeg(list[1])];
  if (list.length === 3)
    return [nickSeg(list[0]), sep(', '), nickSeg(list[1]), sep(', '), nickSeg(list[2])];
  return [nickSeg(list[0]), sep(', '), nickSeg(list[1]), sep(`, +${list.length - 2}`)];
});

const lagMs = computed(() => {
  const a = active.value;
  if (!a) return null;
  const v = networks.states[a.networkId]?.lagMs;
  return typeof v === 'number' ? v : null;
});

// Weechat-style: hidden below the show threshold unless always-show is on.
const lagMinShowMs = computed(() => settings.effective('look.bar.lag_min_show_ms') as number);
const lagAlarmMs = computed(() => settings.effective('look.bar.lag_alarm_ms') as number);
const lagAlwaysShow = computed(() => settings.effective('look.bar.lag_always_show'));

const lagLabel = computed(() => {
  const v = lagMs.value;
  if (v == null) return '';
  if (!lagAlwaysShow.value && v < lagMinShowMs.value) return '';
  if (v < 1000) return `${v}ms`;
  return `${(v / 1000).toFixed(1)}s`;
});

const lagClass = computed(() => {
  const v = lagMs.value;
  if (v == null) return '';
  if (v >= lagAlarmMs.value) return 'alarm';
  if (v >= lagMinShowMs.value) return 'warn';
  return '';
});

const tsFormat = computed(() => settings.effective('look.bar.time_format') as string);
const now = ref(new Date());
let clockTimer: ReturnType<typeof setInterval> | null = null;
let clockAlignTimeout: ReturnType<typeof setTimeout> | null = null;
// Align the first tick to the wall-clock second; otherwise the displayed second
// can be up to ~999ms behind.
onMounted(() => {
  const delay = 1000 - (Date.now() % 1000);
  clockAlignTimeout = setTimeout(() => {
    now.value = new Date();
    clockTimer = setInterval(() => {
      now.value = new Date();
    }, 1000);
  }, delay);
});
onBeforeUnmount(() => {
  if (clockAlignTimeout) clearTimeout(clockAlignTimeout);
  if (clockTimer) clearInterval(clockTimer);
});
const clock = computed(() => formatTimestamp(now.value.toISOString(), tsFormat.value));

const detached = computed(() => !!buffer.value?.detached);
const liveDuringDetach = computed(() => buffer.value?.liveDuringDetach || 0);

// Detached is its own arm: the user can be stuck to the bottom of the slice
// while still off the live tail.
const showPresent = computed(() => detached.value || !stuckToBottom.value);
const presentCount = computed(() => (detached.value ? liveDuringDetach.value : newBelow.value));
const returnPresentLabel = computed(() => {
  const count = presentCount.value > 0 ? ` (${presentCount.value} new)` : '';
  return `Return${count} ↓`;
});

function onReturnToPresent() {
  const buf = buffer.value;
  if (!buf) return;
  // Only a detached buffer re-fetches the live tail. The scroll request covers a
  // slow reattach response.
  if (buf.detached && buf.networkId != null) buffers.returnToPresent(buf.networkId, buf.target);
  requestScrollToBottom();
}

const unreadArrow = computed(() => (unreadAnchor.value === 'down' ? '↓' : '↑'));
const jumpUnreadLabel = computed(() => `Unread ${unreadArrow.value}`);

function onJumpToUnread() {
  requestScrollToUnread();
}

// Both popovers anchor to the same corner at the same z-index, so opening one
// closes the other. The colour picker has no outside-tap dismissal of its own.
function onToggleColorPicker() {
  if (!sendable.value) return;
  const open = !overlay.colorPickerOpen;
  if (open) setUploadMenuOpen(false);
  setColorPickerOpen(open);
}

function onToggleEmojiPanel() {
  if (!sendable.value) return;
  setEmojiPanelOpen(!overlay.emojiPanelOpen);
}

// The menu's `ignore` element: a tap on the toggle must not also count as an
// outside-tap dismissal, or the two cancel out and it never closes.
const uploadMenuBtnEl = ref<HTMLButtonElement | null>(null);

function onToggleUploadMenu() {
  // Uploads held: the button stays live and says why. Needs no buffer, so it
  // answers ahead of the sendable gate.
  if (!auth.canUpload) {
    limits.open();
    return;
  }
  if (!sendable.value) return;
  const open = !overlay.uploadMenuOpen;
  if (open) setColorPickerOpen(false);
  setUploadMenuOpen(open);
}
</script>

<style scoped>
/* A positioning context: the strips pin to the inner bar, and the colour picker
   anchors bottom-right outside the inner row's `overflow: hidden`. DesktopChat
   and MobileChat select `.status-bar` on the root. */
.status-bar {
  background: var(--composer-bg);
  position: relative;
  flex: 0 0 auto;
}
.bar {
  display: flex;
  align-items: center;
  padding: 1ch var(--space-6) 0;
  border-top: 1px solid var(--border);
  color: var(--fg-muted);
  gap: 1ch;
  /* Matches the input bar's line-height so the two rows share a content height. */
  line-height: 1.4;
}
.bar-main {
  display: flex;
  align-items: center;
  min-width: 0;
  flex: 1 1 auto;
  white-space: nowrap;
  overflow: hidden;
  /* The `|` separators get their right-side space from the `::before` margin and
     their left-side space from this gap. */
  gap: 1ch;
}
.bar-tools {
  display: flex;
  align-items: center;
  flex: 0 0 auto;
}
.seg {
  flex: 0 0 auto;
}
/* v-if removes hidden segments from the DOM, so the sibling selector skips them. */
.seg + .seg::before {
  content: '|';
  color: var(--border);
  margin-right: 1ch;
}
.seg.clock {
  color: var(--fg-muted);
}
/* Only the name gives way, so the percentage never truncates. */
.seg.dcc {
  flex: 0 1 auto;
  min-width: 0;
  display: inline-flex;
  align-items: center;
  gap: 1ch;
  background: none;
  border: none;
  padding: 0;
  font: inherit;
  color: var(--accent);
  cursor: pointer;
}
.seg.dcc.warn {
  color: var(--warn);
}
.seg.dcc.muted {
  color: var(--fg-muted);
}
.seg.secure {
  display: inline-flex;
  align-items: center;
  gap: 1ch;
  color: var(--fg-muted);
  flex-shrink: 0;
}
.seg.dcc .lucide,
.seg.dcc .dcc-status,
.seg.dcc .dcc-more {
  flex-shrink: 0;
}
.seg.dcc .dcc-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--fg-muted);
}
.seg.dcc .dcc-more {
  color: var(--fg-muted);
}
/* Shrink-only: the segments after it pack to its right instead of against the
   tool buttons. */
.seg.buffer {
  flex: 0 1 auto;
  color: var(--fg-muted);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.seg.buffer .name {
  color: var(--accent);
}
.seg.buffer .net {
  color: var(--fg-muted);
}
.seg.buffer .modes {
  color: var(--fg-muted);
}
/* Zero basis, growing: takes leftover width without shrinking the others. The
   body is a grid so the excerpt's `minmax(0, max-content)` track counts as 0
   toward min-content (in flex a nowrap excerpt's min-content is its whole text),
   and a child so the segment's `|` ::before stays out of it. */
.seg.reply {
  flex: 1 1 0;
  display: flex;
  align-items: baseline;
  color: var(--fg-muted);
}
.seg.reply .reply-body {
  display: grid;
  grid-template-columns: auto auto auto minmax(0, max-content) auto;
  align-items: baseline;
}
/* An svg has no text baseline, so baseline alignment would ride it high. */
.seg.reply .reply-body > .lucide {
  align-self: center;
}
/* Gaps as margins, not spaces: a space at the edge of a grid item is dropped. */
.seg.reply .reply-label {
  margin-left: 1ch;
}
.seg.reply .reply-label:not(:empty) {
  margin-right: 1ch;
}
.seg.reply .reply-excerpt {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.seg.reply .reply-cancel {
  flex: 0 0 auto;
  background: none;
  border: none;
  color: var(--fg-muted);
  font: inherit;
  cursor: pointer;
  padding: 0 0 0 1ch;
}
.seg.reply .reply-cancel:hover {
  color: var(--fg);
}
.seg.lag {
  color: var(--fg-muted);
}
.seg.lag.warn {
  color: var(--warn);
}
.seg.lag.alarm {
  color: var(--bad);
}
.seg.peer-status.offline {
  color: var(--warn);
}
.seg.peer-status.away {
  color: var(--fg-muted);
}
.seg.upload {
  color: var(--accent);
}
.seg.upload.failed {
  color: var(--bad);
}
.seg.split {
  font-weight: 600;
  letter-spacing: 0.05em;
}
.seg.split.warn {
  color: var(--warn);
}
.seg.split.bad {
  color: var(--bad);
}
.seg.typing > span:first-of-type {
  margin-left: 1ch;
}
.seg.jump-unread,
.seg.return-present {
  background: none;
  border: none;
  color: var(--warn);
  font: inherit;
  padding: 0;
  cursor: pointer;
}
.seg.jump-unread:hover,
.seg.return-present:hover {
  color: var(--fg);
}
.tool-btn {
  background: none;
  border: none;
  color: var(--accent);
  cursor: pointer;
  padding: 0 var(--space-1);
  font-size: inherit;
  line-height: 1.4;
}
.tool-btn:hover:not(:disabled) {
  color: var(--fg);
}
.tool-btn.on:not(:disabled) {
  color: var(--fg);
}
.tool-btn:disabled {
  opacity: 0.4;
  color: var(--fg-muted);
  cursor: default;
}
/* Styled here, not in SuggestionStrip: slot content carries this component's
   scope. */
.emoji-name {
  opacity: 0.6;
}
</style>
