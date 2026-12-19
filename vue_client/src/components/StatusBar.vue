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
        <!-- Jump-to-unread. Scrolls (usually up) to the pinned unread divider
           when it's off-screen and the user hasn't scrolled it into view yet
           this visit. Renders in both modes — catching up matters as much on
           mobile. -->
        <!-- Label bound via v-text (not inline text) so the formatter can't put
             content on its own indented line, whose newline would render as a
             stray leading space after the `|` separator pseudo-element. -->
        <button
          v-if="unreadAnchor"
          class="seg jump-unread"
          type="button"
          v-text="jumpUnreadLabel"
          @click="onJumpToUnread"
        ></button>
        <!-- Return-to-present: the single downward affordance. Shows whenever the
           buffer is detached (viewing a historical slice) OR the user has
           scrolled up off the live tail; the count badge reflects whichever
           applies. Detached → reattach to live; scrolled-up → snap down. Renders
           in both modes — merging the former desktop-only [N new ↓] button in
           means mobile finally gets a way back to the present too. -->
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
        <!-- A DCC chat over TLS (#1157) says so for as long as it is up, since
             the connected line that named the cipher scrolls away. -->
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
        <!-- What's in flight with this DM's nick over DCC (#1085): the pack or
             file moving, or the XDCC queue waiting. One line that truncates,
             never grows; a tap opens the DCC window. Offers are toasts, not this. -->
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
        <!-- Who the draft pings (`+draft/mentions`): the chips of the nick
             suggestion strip, each with an × that stops the ping and leaves the
             word. Divs and @mousedown.prevent for the strip's reason: the
             composer keeps focus and the soft keyboard stays up. -->
        <span v-if="overlay.mentions.length" class="seg mentions"
          ><BellIcon role="img" aria-label="Mentions"><title>Mentions</title></BellIcon
          ><span
            v-for="chip in overlay.mentions"
            :key="chip.key"
            role="button"
            class="mention-chip"
            :title="`${chip.label} will be pinged. Click to not ping.`"
            :aria-label="`Don't ping ${chip.label}`"
            @mousedown.prevent
            @click="removeComposerMention(chip.key)"
            ><span :style="chip.color ? { color: chip.color } : null">{{ chip.label }}</span
            ><XIcon aria-hidden="true" /></span
        ></span>
        <!-- The reply being composed here (#993): the next line sent answers this
             one. × (or Escape in the composer) drops it. @mousedown.prevent keeps
             the composer focused, as the tool buttons do. Last, because it takes
             whatever width the bar has left. -->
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
        <!-- One control for every way a file gets into a message. It used to open
             the OS file dialog straight away, with starred uploads on a second
             button beside it — two controls for one intent. It opens the attach
             menu now, and the menu carries both.

             @mousedown.prevent, which the direct-to-dialog version deliberately did
             NOT have: this is an in-app panel, so the composer should keep focus and
             the soft keyboard should stay up. The old reasoning (a native sheet
             dismisses the keyboard regardless, so preventing the blur only delays
             it into jank) still holds — it has moved onto the menu's own upload
             buttons, which are what actually opens that sheet. -->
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
        <!-- @mousedown.prevent keeps the composer focused (and the iOS keyboard
             up): this opens the in-app colour picker overlay, not a native
             sheet, so the keyboard should stay — same affordance as send. -->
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
      </div>
    </div>
    <!-- Composer overlays — the nick/emoji suggestion strips replace the bar's
         content while active (same chrome, swapped contents); the mIRC colour
         picker pops up from the bar's bottom edge. State and the "where the
         pick gets applied" logic live in useComposerOverlay so MessageInput
         (which owns the textarea) and StatusBar (which renders the popover)
         stay decoupled. -->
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
    <!-- v-if, not v-show: the menu refetches favourites on mount, so the DOM
         lifecycle IS the "load on open" trigger. It also has to be handed its own
         toggle button to exclude from outside-tap dismissal. -->
    <UploadMenu
      v-if="overlay.uploadMenuOpen"
      :ignore="[uploadMenuBtnEl]"
      @close="setUploadMenuOpen(false)"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, ref, onMounted, onBeforeUnmount } from 'vue';
import { useNetworksStore } from '../stores/networks.js';
import { useBuffersStore } from '../stores/buffers.js';
import { useSettingsStore } from '../stores/settings.js';
import { useUploadsStore } from '../stores/uploads.js';
import { inFlight, percentReceived, useDccStore } from '../stores/dcc.js';
import { isXdccPlaceholder } from '../../../shared/xdcc.js';
import { useIgnoresStore } from '../stores/ignores.js';
import { useAuthStore } from '../stores/auth.js';
import { useAccountLimits } from '../composables/useAccountLimits.js';
import { useNickColors } from '../composables/useNickColors.js';
import {
  useScrollState,
  requestScrollToBottom,
  requestScrollToUnread,
} from '../composables/useScrollState.js';
import { useComposing } from '../composables/useComposing.js';
import { splitGateFor } from '../utils/messageSplit.js';
import { formatTimestamp } from '../utils/timestamp.js';
import { isPeerOffline, isPeerAway } from '../utils/peerPresence.js';
import SuggestionStrip from './SuggestionStrip.vue';
import MircColorPicker from './MircColorPicker.vue';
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
  cancelComposerReply,
  removeComposerMention,
  type NickStripItem,
} from '../composables/useComposerOverlay.js';
import { useRepliesStore } from '../stores/replies.js';
import { replyExcerpt } from '../utils/replyText.js';
import NickRef from './NickRef.vue';
import type { EmojiMatch } from '../utils/emojiData.js';
import { dccChatPeer, isChannelTarget, isDccChatTarget } from '../../../shared/channels.js';
import {
  ArrowDownIcon,
  ArrowUpIcon,
  KeyboardIcon,
  LockIcon,
  MessageSquareReplyIcon,
  PaletteIcon,
  PaperclipIcon,
  XIcon,
  BellIcon,
} from '@lucide/vue';
import type { LucideIcon } from '@lucide/vue';

const props = withDefaults(
  defineProps<{
    // Mobile/petite mode: drops the clock segment (not worth the row at phone
    // widths) and hides lag so the typing/split/upload signals stay legible.
    // The buffer name (network/channel + modes) renders in both modes; the
    // self identity (nick + channel-prefix + user modes + away) moves to the
    // input placeholder on mobile, freeing the input row to be just `>`,
    // textarea, and send. (The scroll affordances — jump-to-unread
    // and return-to-present — render in both modes.)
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

// SPLIT at 2 chunks, FLOOD (n) at 3+. Lives just before the typing indicator so
// heavy composers can see it without taking their eyes off the input. Empty /
// single-chunk drafts render nothing. On a multiline network `composing.chunks`
// is the batch (message) count: 1 → MULTILINE (lands as one logical message),
// 2+ → MULTILINE ×N. (#381) The label always states what will happen; see
// splitClass below for when that's coloured as a warning.
const splitLabel = computed(() => {
  if (composing.multiline) {
    return composing.chunks <= 1 ? 'MULTILINE' : `MULTILINE ×${composing.chunks}`;
  }
  if (composing.chunks <= 1) return '';
  if (composing.isAction) return 'ACTION TOO LONG';
  return composing.chunks >= 3 ? `FLOOD (${composing.chunks})` : 'SPLIT';
});
// Severity is about whether the send will be INTERRUPTED, not about length. With
// chat.allow_split_messages on, a split just goes out — so the chip stays as a
// neutral count rather than crying wolf in warn/bad on every long message
// (#578). An overlong /me is still bad: actions never split, they're refused.
// Otherwise it's the composer's own gate (splitGateFor) that says whether a
// Send will stop and ask, so the chip and the toast can't disagree.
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

// Narrate the leg the upload is ACTUALLY on (#545). A percentage appears only where
// one is real — the browser leg, and the provider send when the driver can count
// bytes. Everywhere else the label is indeterminate on purpose: "Processing…" tells
// the truth about an unmeasurable phase, where "100%" told a comfortable lie.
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

// The DCC segment (#1085), for a DM: the transfer moving with that nick, or
// the one asked for, or how many packs wait in the queue. On a phone it
// drops the name and keeps the numbers. The name is muted and truncates; the
// arrow and the status carry the tone, so the percentage is what stands out.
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
  // The DM a nick's transfers belong to is the one findDm resolves for it,
  // the house rule for matching a nick to its buffer.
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
    // The pack number is the subject here, so it stays on a phone.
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

const overlay = useComposerOverlay();
const emojiKeyFor = (m: EmojiMatch): string => m.name;
const nickKeyFor = (item: NickStripItem): string => item.nick.toLowerCase();
// Route the chip click through selectNick (which fires the host's registered
// onNickSelect). hover events are wired straight to setNickActive on the
// template — same shape as the emoji strip.
const onNickStripSelect = (item: NickStripItem): void => selectNick(item.nick);

const isChannel = computed(() => isChannelTarget(active.value?.target));

const networkLabel = computed(() => {
  const a = active.value;
  return a?.network?.name || '';
});

// For server pseudo-buffers we drop the redundant trailing `:server:<id>` and
// just show the network name (no `/`). Channels/DMs show the raw target.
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

// DM-only persistent peer state. Surfaces "<nick> is offline" when the server
// has flipped them offline (their reply won't be seen live), and an
// "<nick> is away" sub-state when they're flagged AFK but still reachable.
// Server pseudo-buffers and channels skip this entirely.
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
// A `=nick` DCC chat has no IRC presence (peerFor deliberately answers null
// for it), but it has the thing presence is really standing in for: whether
// anything you type will arrive. When no session is live, say so in the same
// slot and style a DM uses for an offline peer — otherwise the buffer looks
// exactly as usable as a connected one, and the first sign is a line that
// doesn't send. The session is independent of the IRC link, so this reads the
// DCC state, never the network's.
const dccChatDown = computed(() => {
  const a = active.value;
  if (!a || !isDccChatTarget(a.target)) return false;
  return !networks.isDccChatLive(a.networkId, a.target);
});
// The lock for a live chat over TLS. Live only: a dead secure chat is just a
// dead chat, and the "not connected" line above already covers it.
const dccChatSecure = computed(() => {
  const a = active.value;
  if (!a || !isDccChatTarget(a.target)) return false;
  return networks.isDccChatSecure(a.networkId, a.target);
});
const peerStatusLabel = computed(() => {
  if (dccChatDown.value) {
    const a = active.value!;
    const peer = dccChatPeer(a.target);
    // A secure chat suggests a secure re-offer (#1157): `/dcc chat` alone
    // would start the next one in the clear.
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

// Weechat-style visibility: hide entirely when lag is below the show threshold,
// unless the user has opted into always-show. Above the threshold we render the
// raw value (no "lag: " prefix), warn-colored normally and bad-colored once the
// alarm threshold is crossed so a real spike is impossible to miss.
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

// Clock lives in the status bar now. Same 1s tick + same format setting as
// the input bar used to have, so existing look.bar.time_format keeps working.
const tsFormat = computed(() => settings.effective('look.bar.time_format') as string);
const now = ref(new Date());
let clockTimer: ReturnType<typeof setInterval> | null = null;
let clockAlignTimeout: ReturnType<typeof setTimeout> | null = null;
// Align the first tick to the next wall-clock second boundary before
// kicking off the 1s interval. Without this, the displayed second can be
// up to ~999ms behind any NTP-synced clock — we tick from whatever
// sub-second offset mount happened at, and HH:mm:ss formatting floors.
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

// One downward affordance covering both "scrolled up on the live tail" and
// "viewing a detached historical slice". Detached forces stickToBottom false
// when the slice lands, but the user can scroll to the bottom OF THE SLICE
// (stuck=true) while still off the live tail — so detached must be its own
// arm of the condition, not folded into !stuckToBottom.
const showPresent = computed(() => detached.value || !stuckToBottom.value);
// Count badge: messages that arrived while detached, else the live unread-
// below count tracked by the scroll state.
const presentCount = computed(() => (detached.value ? liveDuringDetach.value : newBelow.value));
// Built as a single string (and bound with v-text in the template) rather than
// inline template text so no formatter-injected indentation whitespace can
// leak into the rendered label — see the button markup for why that matters.
const returnPresentLabel = computed(() => {
  const count = presentCount.value > 0 ? ` (${presentCount.value} new)` : '';
  return `Return${count} ↓`;
});

function onReturnToPresent() {
  const buf = buffer.value;
  if (!buf) return;
  // Only a detached buffer needs to re-fetch the live tail; a plain scrolled-
  // up live buffer just snaps down. The reattach response replaces messages
  // and trips the wholesale-replace branch in MessageList's watcher (which
  // snaps to bottom and resets stickToBottom); the token is belt-and-
  // suspenders for a slow response.
  if (buf.detached && buf.networkId != null) buffers.returnToPresent(buf.networkId, buf.target);
  requestScrollToBottom();
}

const unreadArrow = computed(() => (unreadAnchor.value === 'down' ? '↓' : '↑'));
const jumpUnreadLabel = computed(() => `Unread ${unreadArrow.value}`);

function onJumpToUnread() {
  requestScrollToUnread();
}

// ⚠ The bar's two popovers are anchored to the SAME corner with the same z-index,
// so opening one must close the other or they render stacked on top of each other.
// The colour picker has no outside-tap dismissal of its own (only its own `close`
// action), so nothing else would ever take it down.
function onToggleColorPicker() {
  if (!sendable.value) return;
  const open = !overlay.colorPickerOpen;
  if (open) setUploadMenuOpen(false);
  setColorPickerOpen(open);
}

// Passed to the menu as its `ignore` element: a tap on the toggle must not also
// count as an outside-tap dismissal, or the two cancel out and it never closes.
const uploadMenuBtnEl = ref<HTMLButtonElement | null>(null);

function onToggleUploadMenu() {
  // Held from uploading: the button stays live and says why (and, hosted,
  // the way out) rather than sitting dead in the bar. Needs no buffer, so it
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
/* The component root carries no chrome of its own — it's a positioning
   context so the strips can pin to the inner bar via `position: absolute;
   inset: 0;` and the colour picker can anchor to the bottom-right without
   the inner row's `overflow: hidden` clipping it. Keeping the `.status-bar`
   class on the root preserves the contract with consumers' scoped-CSS
   selectors (DesktopChat's grid placement, MobileChat's flex sizing). */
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
  /* Match the input bar's line-height (1.4 — tighter than the body default
     of 1.55 used for message text). Status + input are sibling rows of
     bottom chrome and need to share a content height; without this they
     drift apart and the sidebar-foot (also overridden to 1.4 below) and
     the input bar end up at different heights even with identical box
     padding. */
  line-height: 1.4;
}
.bar-main {
  display: flex;
  align-items: center;
  min-width: 0;
  flex: 1 1 auto;
  white-space: nowrap;
  overflow: hidden;
  /* Segments live here now (the send-button PR moved them out of `.bar`).
     The `|` separators get their right-side space from the `::before`
     margin, but rely on this gap for the matching left-side space — without
     it the pipe sits flush against the previous segment and floats off the
     next one. Mirrors the `gap` `.bar` carries between main + tools. */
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
/* Pipe separator between consecutive visible segments. v-if removes hidden
   segments from the DOM, so adjacent-sibling matching naturally skips them. */
.seg + .seg::before {
  content: '|';
  color: var(--border);
  margin-right: 1ch;
}
.seg.clock {
  color: var(--fg-muted);
}
/* Shrinks before anything else on the row, the filename going first. */
/* The arrow and the status take the tone; the name and the queue count stay
   muted, and only the name gives way, so the percentage never truncates. */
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
/* Shrink-only (grow: 0): the buffer name takes its natural width and lets the
   segments after it (peer-status/lag/upload/split/typing) pack immediately to
   its right — left-aligned — instead of being shoved against the tool buttons.
   It still shrinks + ellipsis-truncates when the row is too tight to fit. */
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
/* Takes the width the other segments leave (a zero basis, growing), so it never
   makes them shrink — and its floor is icon + label + nick + ×, so only the
   excerpt ever gives way. The body is a grid for that floor: the excerpt's
   `minmax(0, max-content)` track counts as 0 toward its min-content, where in
   flex a nowrap excerpt's min-content is its whole text. The body is a child
   rather than the segment itself so the `|` separator (the segment's ::before)
   stays out of the grid's columns. */
/* Who the draft pings: a bell, then a nick and an × each. Gives way before the
   fixed segments do; the chips past the edge are cut off. */
.seg.mentions {
  flex: 0 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 1ch;
  overflow: hidden;
}
/* The `|` is a flex child here, so the gap already spaces it. */
.seg + .seg.mentions::before {
  margin-right: 0;
}
.seg.mentions > .lucide {
  flex: none;
  color: var(--fg-muted);
}
/* No fill and no padding: the bar's own 1ch rhythm spaces the chips. */
.mention-chip {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 0.25ch;
  color: var(--fg);
  cursor: pointer;
  user-select: none;
  touch-action: manipulation;
}
/* Smaller than the bar's icons, and sat on the nick's x-height, not centred on
   the whole line box, where it rides high beside lowercase text. */
.mention-chip .lucide {
  width: 0.8em;
  height: 0.8em;
  position: relative;
  top: 0.08em;
  color: var(--fg-muted);
}
@media (hover: hover) {
  .mention-chip:hover .lucide {
    color: var(--fg);
  }
}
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
/* An svg has no text baseline, so baseline alignment would sit the icon's bottom
   edge on the text's baseline, riding high; centre it on the row instead. */
.seg.reply .reply-body > .lucide {
  align-self: center;
}
/* Gaps as margins, not spaces: a space at the edge of a grid item is dropped.
   The one after the icon lives on the label. The compact bar drops the words and
   keeps the gap. */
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
/* Keyboard glyph standing in for the old "Typing:" label, with a 1ch gap before
   the first nick to match the bar's gap/pipe spacing. */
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
/* An open popover's toggle stays lit, so the star doesn't read as a stray
   permanently-highlighted control while its panel is up. */
.tool-btn.on:not(:disabled) {
  color: var(--fg);
}
.tool-btn:disabled {
  opacity: 0.4;
  color: var(--fg-muted);
  cursor: default;
}
/* Emoji suggester chip body — the glyph leads, the `:shortcode:` trails
   muted so two near-identical emoji stay distinguishable. Styled here (not
   in SuggestionStrip) because slot content carries this component's scope. */
.emoji-name {
  opacity: 0.6;
}
</style>
