<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<template>
  <div
    ref="scroller"
    class="message-list"
    :class="{ compact: compactMode, avatars: showAvatars, 'nick-max': nickColumnMax > 0 }"
    @scroll="onScroll"
    @wheel="onWheel"
    @touchstart.passive="onTouchStart"
    @touchmove.passive="onTouchMove"
    @pointermove.passive="onListPointer"
    @pointerleave="onListPointerLeave"
    @pointerdown.passive="onListPointerDown"
    @contextmenu.capture="onListContextMenu"
    @focusin="onListFocusIn"
    @focusout="onListFocusOut"
  >
    <!-- No "loading older…" notice: appearing above the view during a fetch
         shifts scrollTop and breaks the prepend anchor, or with browser scroll
         anchoring leaves scrollTop near the top so maybeRequestHistory cascades. -->
    <!-- "no older", not "start of history": with retention the oldest stored
         line is usually not the first ever said. -->
    <div v-if="!buffer?.hasMoreOlder && messages.length" class="notice">— no older messages —</div>
    <!-- The last branch covers every row being filtered out (e.g. an
         inconsistent /clear marker). -->
    <p v-if="initialLoading" class="notice empty">Loading messages…</p>
    <p v-else-if="!messages.length" class="notice empty">No messages yet.</p>
    <p v-else-if="!renderRows.length" class="notice empty">No messages to show.</p>
    <!-- No comment between the branches of the chain below: Vue's dev build
         keeps it and wraps the next branch in an unoptimised fragment, so every
         row redraws with the list. Nothing inside a MessageRow may name `entry` (#1639). -->
    <template v-for="entry in renderRows" :key="entry.key">
      <div
        v-if="entry.divider === 'unread'"
        :ref="setUnreadDividerEl"
        class="notice unread-divider"
      >
        <span class="notice-label">unread</span>
      </div>
      <div v-else-if="entry.divider === 'away'" class="notice presence-divider">
        <span class="notice-label"
          >away<template v-if="entry.awayMessage">: {{ entry.awayMessage }}</template></span
        >
      </div>
      <div v-else-if="entry.divider === 'back'" class="notice presence-divider">
        <span class="notice-label"
          >back (gone {{ formatDuration(entry.awayAt ?? '', entry.backAt ?? '') }})</span
        >
      </div>
      <div v-else-if="entry.divider === 'date'" class="notice date-divider">
        <span class="notice-label">{{ entry.dateStr }}</span>
      </div>
      <div v-else-if="entry.divider === 'cleared'" class="notice cleared-divider">
        <span class="notice-label"
          >cleared {{ userDateTime(entry.clearedAt ?? '') }}
          <button type="button" class="cleared-undo" @click="onUnclearClick">
            Show earlier messages
          </button></span
        >
      </div>
      <div
        v-else-if="entry.consolidation"
        class="line type-cons"
        :class="{ 'cont-time': entry.continuationTime }"
        :data-cons-first-id="entry.firstId ?? null"
        :data-cons-last-id="entry.lastId ?? null"
      >
        <span class="time" :title="dateTitle(entry.time)">{{
          entry.continuationTime ? '' : time(entry.time)
        }}</span>
        <span class="prefix p-cons">--</span>
        <span class="body meta-body">
          <template v-for="(g, gi) in entry.groups" :key="gi"
            ><template v-if="gi > 0">; </template
            ><template v-for="(item, ii) in g.visible" :key="ii"
              ><template v-if="ii > 0">{{
                ii === g.visible.length - 1 && g.hidden === 0 ? ' and ' : ', '
              }}</template
              ><template v-if="g.kind === 'renamed'"
                ><NickRef
                  :nick="asRename(item).from"
                  interactive
                  @click.stop.prevent="onNickMenu($event, asRename(item).from)" />
                →
                <NickRef
                  :nick="asRename(item).to"
                  interactive
                  @click.stop.prevent="onNickMenu($event, asRename(item).to)" /></template
              ><template v-else
                ><NickRef
                  :nick="asNick(item).nick"
                  interactive
                  @click.stop.prevent="
                    onNickMenu($event, asNick(item).nick)
                  " /></template></template
            ><template v-if="g.hidden > 0"
              >, and {{ g.hidden }} {{ g.hidden === 1 ? 'other' : 'others' }}</template
            ><template v-if="g.kind === 'joined'"> joined</template
            ><template v-else-if="g.kind === 'left'"> left</template
            ><template v-else-if="g.kind === 'reconnected'"> reconnected</template
            ><template v-else-if="g.kind === 'joinedAndLeft'"> joined briefly</template
            ><template v-else-if="g.kind === 'rehosted'"> changed host</template
            ><template v-else-if="g.kind === 'limitSet' || g.kind === 'limitRemoved'">{{
              limitPhrase(g, modeWords)
            }}</template
            ><template v-else-if="g.letter">{{ modePhrase(g, modeWords) }}</template></template
          ><button
            type="button"
            class="cons-toggle"
            :aria-expanded="!!entry.expanded"
            aria-label="Each event"
            :title="entry.expanded ? 'Hide each event' : 'Show each event'"
            @click="toggleRun(entry, $event)"
          >
            <component
              :is="entry.expanded ? ChevronDownIcon : ChevronRightIcon"
              aria-hidden="true"
            /></button
          ><span
            v-if="compactMode && !entry.continuationTime"
            class="time trailing"
            :title="dateTitle(entry.time)"
            >{{ time(entry.time) }}</span
          >
        </span>
      </div>
      <MessageRow v-else v-slot="{ row, active }" :row="entry" :id="entry.m?.id">
        <div
          class="line"
          :class="rowClass(row)"
          :data-msg-id="row.m?.id ?? null"
          @click="onMessageRowClick($event, row.m)"
          @contextmenu="onMessageRowContextMenu($event, row.m)"
        >
          <template v-if="compactHead(row.m)">
            <NickAvatar
              v-if="showAvatars && !row.continuationAuthor"
              class="avatar"
              :nick="headAuthor(row.m)"
              :network-id="buffer?.networkId ?? null"
              :self="row.m?.self"
              :plain="!!row.m?.relayBot"
              :mark="avatarMark(row.m)"
              :interactive="nickHead(row.m)"
              @click="onAvatarClick($event, row.m)"
            />
            <!-- A non-nick head (notice, server) is a plain caption with no menu or
                 lookup (#1180): a notice's "nick" is often not a person, and a lookup
                 would dress a status line as whoever holds that nick. -->
            <div v-if="!row.continuationAuthor" class="head">
              <span
                class="prefix"
                :class="prefixClass(row.m)"
                :style="nickHead(row.m) ? null : headStyle(row.m)"
                ><NickRef
                  v-if="nickHead(row.m)"
                  :nick="row.m?.nick ?? ''"
                  :modes="authorModes(row.m)"
                  :show-prefix="showModePrefix"
                  :prefix="memberPrefix"
                  :plain="!!row.m?.relayBot"
                  :self="relaySelf(row.m)"
                  interactive
                  @click.stop.prevent="onNickMenu($event, row.m?.nick, row.m)"
                /><template v-else>{{ headCaption(row.m) }}</template></span
              >
              <span
                v-if="row.m?.relaySource"
                class="relay-source"
                :style="{ minWidth: relaySourceFloor(row.m.relaySource) }"
                :title="'Relayed via ' + row.m.relayBot"
                >{{ row.m.relaySource }}</span
              >
              <span class="time" :title="timeTitle(row.m)">{{ time(row.m?.time) }}</span>
            </div>
          </template>
          <template v-else>
            <span class="time" :title="timeTitle(row.m)">{{
              row.continuationTime ? '' : time(row.m?.time)
            }}</span>
            <span
              class="prefix"
              :class="prefixClass(row.m)"
              :style="
                row.continuationAuthor || row.m?.type === 'message' ? null : prefixStyle(row.m)
              "
              ><!-- A box of its own so a maximum nick column (#1405) can cut it short;
                    the `+` marks a cut cell. --><span class="prefix-text"
                ><template v-if="row.m?.type === 'message' && !row.continuationAuthor"
                  ><NickRef
                    :nick="row.m?.nick ?? ''"
                    :modes="authorModes(row.m)"
                    :show-prefix="showModePrefix"
                    :prefix="memberPrefix"
                    :plain="!!row.m?.relayBot"
                    :self="relaySelf(row.m)"
                    interactive
                    @click.stop.prevent="onNickMenu($event, row.m?.nick, row.m)" /></template
                ><template v-else>{{
                  row.continuationAuthor ? '' : prefixText(row.m)
                }}</template></span
              ><span v-if="nickColumnMax > 0" class="prefix-more" aria-hidden="true">+</span></span
            >
          </template>
          <span class="body" :class="bodyClass(row.m)">
            <!-- IRCv3 reply (#993): inside the body, so it does not break the author's run. -->
            <ReplyQuote
              v-if="row.m?.replyTo && !row.replyContinued"
              :parent="row.replyParent ?? null"
              :network-id="buffer?.networkId ?? null"
              @jump="onReplyContextClick"
            />
            <!-- STATUSMSG (#1408). On every line of a run: each says who could read it. -->
            <span
              v-if="row.m?.statusmsg"
              class="status-to"
              :title="statusAudience(row.m.statusmsg, memberPrefix)"
              >{{ row.m.statusmsg }}{{ row.m.target }}</span
            >
            <!-- +channel-context (#1614): sent to the user alone, shown in this channel. -->
            <span
              v-if="row.m?.private"
              class="status-to"
              title="Sent to you privately. Nobody else in the channel saw it."
              >(only visible to you)</span
            >
            <span
              v-if="row.m?.fishPlain"
              class="status-to"
              title="This buffer has a FiSH key, and this line was not encrypted."
              >(not encrypted)</span
            >
            <span
              v-if="row.m?.fishFailed"
              class="status-to"
              title="Encrypted with FiSH, and cut short on the way. It can't be read."
              >(could not decrypt)</span
            >
            <!-- A relayed /me (#1684): the speaker is no channel member, so it is drawn
                 here, plain, and kept out of the body's nick pass. --><template
              v-if="relayedAction(row.m)"
              ><NickRef
                :nick="row.m?.nick ?? ''"
                plain
                :self="relaySelf(row.m)"
                interactive
                @click.stop.prevent="onNickMenu($event, row.m?.nick, row.m)"
              />{{ ' '
              }}<span
                v-if="row.m?.relaySource && !compactHead(row.m)"
                class="relay-via"
                :title="'Relayed via ' + row.m.relayBot"
                >[{{ relayLabel(row.m) }}]</span
              ></template
            ><span
              v-else-if="row.m?.relaySource && !row.continuationAuthor && !compactHead(row.m)"
              class="relay-via"
              :title="'Relayed via ' + row.m.relayBot"
              >[{{ relayLabel(row.m) }}]</span
            ><!-- MessageBody must precede RenderSegments: previewBody is strictly narrower
                  than hasInlineText, and reversed every previewable message would render
                  twice. Only a deleted line's placeholder (#1013) goes ahead of it. --><template
              v-if="row.m?.redaction"
              ><span class="deleted">{{
                redactionLabel(row.m.redaction, row.m.relayBot ?? row.m.nick)
              }}</span
              ><button
                v-if="row.m.redaction.text"
                type="button"
                class="cons-toggle"
                :aria-expanded="row.m.revealedText != null"
                aria-label="What it said"
                :title="row.m.revealedText != null ? 'Hide what it said' : 'Show what it said'"
                @click.stop="toggleDeleted(row.m, $event)"
              >
                <component
                  :is="row.m.revealedText != null ? ChevronDownIcon : ChevronRightIcon"
                  aria-hidden="true"
                /></button></template
            ><MessageBody
              v-else-if="previewBody(row.m)"
              :text="row.m?.text"
              :segments="textSegments(row.m)"
              :self-color="selfColor"
              :network-id="buffer?.networkId ?? null"
              :buffer-id="buffer?.id ?? null"
              interactive-nicks
              :blockquotes="row.m?.type === 'message'"
              @nick-click="onMentionMenu"
              @measured="repinAfterPreviewGrowth(true)"
            /><RenderSegments
              v-else-if="hasInlineText(row.m)"
              :segments="textSegments(row.m)"
              :self-color="selfColor"
              :network-id="buffer?.networkId ?? null"
              interactive-nicks
              :blockquotes="row.m?.type === 'message'"
              @nick-click="onMentionMenu"
            />
            <template v-else-if="row.m?.type === 'join'"
              ><NickRef
                :nick="row.m.nick ?? ''"
                interactive
                @click.stop.prevent="onNickMenu($event, row.m?.nick, row.m)"
              />{{ joinAccountSuffix(row.m) }}{{ eventHostSuffix(row.m) }} joined</template
            >
            <template v-else-if="row.m?.type === 'part'"
              ><NickRef
                :nick="row.m.nick ?? ''"
                interactive
                @click.stop.prevent="onNickMenu($event, row.m?.nick, row.m)"
              />{{ eventHostSuffix(row.m) }} left<template v-if="row.m.text">
                (<LinkedText :text="row.m.text" />)</template
              ></template
            >
            <template v-else-if="row.m?.type === 'quit'"
              ><NickRef
                :nick="row.m.nick ?? ''"
                interactive
                @click.stop.prevent="onNickMenu($event, row.m?.nick, row.m)"
              />{{ eventHostSuffix(row.m) }} quit<template v-if="row.m.text">
                (<LinkedText :text="row.m.text" />)</template
              ></template
            >
            <template v-else-if="row.m?.type === 'chghost'"
              ><NickRef
                :nick="row.m.nick ?? ''"
                interactive
                @click.stop.prevent="onNickMenu($event, row.m?.nick, row.m)"
              />{{ eventHostSuffix(row.m) }} changed host to {{ chghostMask(row.m) }}</template
            >
            <template v-else-if="row.m?.type === 'kick'"
              ><NickRef
                :nick="row.m.kicked ?? ''"
                interactive
                @click.stop.prevent="onNickMenu($event, row.m?.kicked)"
              />
              kicked by
              <NickRef
                :nick="row.m.nick ?? ''"
                interactive
                @click.stop.prevent="onNickMenu($event, row.m?.nick, row.m)"
              /><template v-if="row.m.text">
                (<LinkedText :text="row.m.text" />)</template
              ></template
            >
            <template v-else-if="row.m?.type === 'invite'"
              ><NickRef
                :nick="row.m.nick ?? ''"
                interactive
                @click.stop.prevent="onNickMenu($event, row.m?.nick, row.m)" />
              invited
              <NickRef
                :nick="row.m.invited ?? ''"
                interactive
                @click.stop.prevent="onNickMenu($event, row.m?.invited)"
            /></template>
            <template v-else-if="row.m?.type === 'nick'"
              ><NickRef
                :nick="row.m.nick ?? ''"
                interactive
                @click.stop.prevent="onNickMenu($event, row.m?.nick, row.m)"
              />
              is now
              <NickRef
                :nick="row.m.newNick ?? ''"
                interactive
                @click.stop.prevent="onNickMenu($event, row.m?.newNick, row.m)"
              />{{ eventHostSuffix(row.m) }}</template
            >
            <template v-else-if="row.m?.type === 'mode'"
              ><NickRef
                :nick="row.m.nick ?? ''"
                interactive
                @click.stop.prevent="onNickMenu($event, row.m?.nick, row.m)"
              /><template
                v-for="(seg, si) in describeMode(row.m.modes, row.m.text, modeWords)"
                :key="si"
                ><template v-if="seg.t === 'nick'"
                  ><NickRef
                    :nick="seg.nick"
                    interactive
                    @click.stop.prevent="onNickMenu($event, seg.nick)" /></template
                ><template v-else>{{ seg.text }}</template></template
              ></template
            >
            <template v-else-if="row.m?.type === 'topic'"
              >topic set by
              <NickRef
                :nick="row.m.nick ?? ''"
                interactive
                @click.stop.prevent="onNickMenu($event, row.m?.nick, row.m)" /><template
                v-if="row.m.text"
                >: <LinkedText :text="row.m.text" /></template
            ></template>
            <template
              v-else-if="
                row.m?.type === 'motd' ||
                row.m?.type === 'system' ||
                row.m?.type === 'e2e' ||
                row.m?.type === 'ctcp' ||
                row.m?.type === 'dcc'
              "
              ><LinkedText :text="row.m.text ?? ''"
            /></template>
            <template v-else-if="row.m?.type === 'error'"
              ><LinkedText :text="row.m.text ?? ''"
            /></template>
            <!-- After the chain's last branch: a `v-if` between the branches re-parents
                 the rest of the event chain (join/part/quit/…) onto its own condition. --><span
              v-if="compactMode && !compactHead(row.m) && !row.continuationTime"
              class="time trailing"
              :title="timeTitle(row.m)"
              >{{ time(row.m?.time) }}</span
            >
            <!-- A deleted line's reactions are removed with it (#1013). --><ReactionRow
              v-if="row.m && reactable(row.m) && !row.m.redaction"
              :message="row.m"
              :interactive="row.m.type !== 'notice' && !row.m.e2e"
              @measured="repinAfterPreviewGrowth(true)"
            /><span v-if="row.m?.revealedText != null" class="deleted-words"
              ><RenderSegments
                :segments="revealedSegments(row.m)"
                :self-color="selfColor"
                :network-id="buffer?.networkId ?? null"
            /></span>
            <span v-if="row.m?.notSent" class="not-sent"
              >{{ notSentCaption(row.m.notSent) }}
              <button type="button" class="not-sent-act" @click.stop="retryLine(row.m)">
                Retry</button
              ><button type="button" class="not-sent-act" @click.stop="discardLine(row.m)">
                Discard
              </button></span
            >
          </span>
          <div
            v-if="active && eligibleForActions(row.m)"
            class="row-actions"
            role="group"
            aria-label="Message actions"
          >
            <button
              v-for="a in actionsFor(row.m)"
              :key="a.key"
              type="button"
              class="row-action"
              :class="{ active: a.active }"
              :title="a.label"
              :aria-label="a.label"
              @click.stop="runAction(a.key, row.m)"
              @contextmenu.stop.prevent
            >
              <component :is="a.icon" />
            </button>
          </div>
        </div>
      </MessageRow>
    </template>
  </div>
  <IgnoreModal
    v-if="ignoreTarget"
    :nick="ignoreTarget.nick || ''"
    :user="ignoreTarget.user || null"
    :host="ignoreTarget.host || null"
    :network-id="ignoreTarget.networkId || null"
    @close="ignoreTarget = null"
  />
</template>

<script setup lang="ts">
import { ref, computed, watch, nextTick, onMounted, onBeforeUnmount, provide } from 'vue';
import type { CSSProperties, ComponentPublicInstance, ComputedRef } from 'vue';
import { useNetworksStore, type AwayState, type PendingSend } from '../../stores/networks.js';
import {
  ignoresClear,
  MAX_PER_BUFFER,
  useBuffersStore,
  type BufferMember,
} from '../../stores/buffers.js';
import { scopeOf, useSettingsStore } from '../../stores/settings.js';
import { useIgnoresStore } from '../../stores/ignores.js';
import { useReplyQuote } from '../../composables/useReplyQuote.js';
import { useRedactionsStore } from '../../stores/redactions.js';
import { redactionLabel } from '../../../../shared/redaction.js';
import { useRelayBotsStore } from '../../stores/relayBots.js';
import { socketSend } from '../../composables/useSocket.js';
import { notSentCaption, outboxHeld } from '../../lib/outbox.js';
import { discardOutboxLine, retryOutboxLine } from '../../composables/useSocket.js';
import { useNickColors } from '../../composables/useNickColors.js';
import { useViewport } from '../../composables/useViewport.js';
import {
  setStuckToBottom,
  bumpNewBelow,
  requestScrollToUnread,
  resetScrollState,
  setUnreadAnchor,
  useScrollState,
} from '../../composables/useScrollState.js';
import type { RenderSegment } from '../../utils/nickColor.js';
import ReplyQuote from './ReplyQuote.vue';
import { ROWS_IN_USE } from './MessageRow.vue';
import { parseUserHost } from '../../utils/userhost.js';
import { prefixOf, statusAudience } from '../../utils/memberPrefix.js';
import { formatTimestamp, formatDuration, formatDate } from '../../utils/timestamp.js';
import { is12Hour, theirTimeTitle } from '../../utils/timeZone.js';
import { userDateTime } from '../../utils/userClock.js';
import { limitPhrase, modePhrase } from '../../utils/consolidate.js';
import { historyCountBy } from '../../lib/historyPaging.js';
import type { NickEntry, RenameEntry } from '../../../../shared/consolidate.js';
import { headedType } from '../../utils/collapseDisplay.js';
import { describeMode } from '../../../../shared/modeNarration.js';
import NickRef from './NickRef.vue';
import NickAvatar from './NickAvatar.vue';
import LinkedText from './LinkedText.vue';
import RenderSegments from './RenderSegments.vue';
import MessageRow from './MessageRow.vue';
import MessageBody from './MessageBody.vue';
import { previewRevision } from '../../composables/useLinkPreview.js';
import { usePreviewBody } from '../../composables/usePreviewBody.js';
import IgnoreModal from '../modals/IgnoreModal.vue';
import {
  useMessageActions,
  privateTarget,
  replyable,
  replyTagsGoOut,
} from '../../composables/useMessageActions.js';
import type {
  MessageContext,
  MessageAction,
  MessageActionKey,
} from '../../composables/useMessageActions.js';
import { useMemberActions } from '../../composables/useMemberActions.js';
import type { MemberContext, MemberLike } from '../../composables/useMemberActions.js';
import { useContextMenu, type ContextMenuItem } from '../../composables/useContextMenu.js';
import { useWhoisStore } from '../../stores/whois.js';
import {
  addressNick,
  cancelComposerReply,
  quoteInComposer,
  focusComposer,
} from '../../composables/useComposerOverlay.js';
import { setViewedBuffer } from '../../composables/useViewedBuffer.js';
import { isAttended, onAttentionChange } from '../../composables/useAttention.js';
import { isChannelTarget, dccChatPeer } from '../../../../shared/channels.js';
import { folderFor, sameName } from '../../utils/foldName.js';
import ReactionRow from './ReactionRow.vue';
import type { ReplyParent } from '../../../../shared/replies.js';
import { useRepliesStore } from '../../stores/replies.js';
import { emitJumpIntent } from '../../composables/useJumpIntent.js';
import { setUnreadDividerShown } from '../../lib/unreadDivider.js';
import { setReaderPlace } from '../../lib/readerPlace.js';
import { expandedRuns, runKeys } from '../../composables/expandedRuns.js';
import { orderByTime } from '../../lib/messageOrder.js';
import { logLine, rowsInSelection, trimBlankEdges, type LogContext } from '../../lib/copyLog.js';
import { eventMark } from '../../../../shared/logLine.js';
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  IdCardIcon,
  MessageSquareReplyIcon,
  RotateCwIcon,
  SatelliteDishIcon,
  TrashIcon,
} from '@lucide/vue';
import {
  useRenderRows,
  type ChatMessage,
  type RenderRow,
} from '../../composables/useRenderRows.js';

interface IgnoreTarget {
  nick?: string;
  user: string | null;
  host: string | null;
  networkId?: number;
}

const props = withDefaults(
  defineProps<{
    pendingScrollId?: number | string | null;
  }>(),
  { pendingScrollId: null },
);

const networks = useNetworksStore();
const buffers = useBuffersStore();
const settings = useSettingsStore();
const ignores = useIgnoresStore();
const replyQuote = useReplyQuote();
const redactions = useRedactionsStore();
const replies = useRepliesStore();
const relayBots = useRelayBotsStore();
const nicks = useNickColors();
const { isMobile, canHover } = useViewport();

const actionItalic = computed(() => !!settings.effective('look.action.italic'));
// Off: no bar, and a left-click on a message opens the action menu (#392).
// A device with no hover never gets the bar.
const hoverActions = computed(() => !!settings.effective('look.message.hover_actions'));
// The message whose action menu is open; its row gets a `selected` background (#392).
const selectedMessageId = ref<number | null>(null);
// Own nick: the theme's colour, or the one published on this network (#1452).
const selfColor = computed<string | null>(() => nicks.selfColorOn(buffer.value?.networkId) ?? null);
const dateFormat = computed(() => String(settings.effective('look.buffer.date_format') ?? ''));
const tsFormat = computed(() =>
  settings.effective(
    compactMode.value ? 'look.buffer.time_format_modern' : 'look.buffer.time_format',
  ),
);

const scroller = ref<HTMLElement | null>(null);
const stickToBottom = ref(true);

// The widest the nick and time columns have been for this buffer, in px; 0 is
// no floor. Grow-only: a column that also shrank would rewrap every line when
// the widest nick's row left the loaded window (#1405).
// Each row is its own grid and the floors line the columns up (#1639): as
// subgrids of the list, Safari laid every row out again for each line added.
// Written to the element by hand: a bound style would redraw the whole list.
let nickColumnFloor = 0;
let timeColumnFloor = 0;
function setColumnFloors(nickFloor: number, timeFloor: number) {
  nickColumnFloor = nickFloor;
  timeColumnFloor = timeFloor;
  const el = scroller.value;
  if (!el) return;
  for (const [name, px] of [
    ['--nick-col-floor', nickFloor],
    ['--time-col-floor', timeFloor],
  ] as const) {
    if (px > 0) el.style.setProperty(name, `${px}px`);
    else el.style.removeProperty(name);
  }
}
function resetColumnFloors() {
  if (nickColumnFloor !== 0 || timeColumnFloor !== 0) setColumnFloors(0, 0);
}
// The font the floors were measured in; a change voids them.
let nickColumnFont = '';
// The reader's limits on the column (WeeChat's prefix_align_min/max), in
// characters, 0 for none.
const nickColumnMax = computed(
  () => Number(settings.effective('look.message.traditional.nick_column_max')) || 0,
);
const nickColumnMin = computed(
  () => Number(settings.effective('look.message.traditional.nick_column_min')) || 0,
);

// Marks the cells whose text the maximum cut short, so each shows its `+`.
// Measured, not counted: a display name, a mode glyph and the font all change
// how wide a nick draws. Every read before any write, so the pass costs one layout.
function markClippedNicks() {
  const el = scroller.value;
  if (!el || compactMode.value || nickColumnMax.value <= 0) return;
  const texts = Array.from(el.querySelectorAll<HTMLElement>('.line > .prefix > .prefix-text'));
  // A cut cell's text has already given a character up to its `+`, so it is
  // measured against the room both have: against its own box, a name that
  // came to fit exactly would stay cut. A pixel over is rounding, and fits.
  const clipped = texts.map((text) => {
    const more = text.nextElementSibling as HTMLElement | null;
    const room = text.clientWidth + (more ? more.offsetWidth : 0);
    return text.scrollWidth > room + 1;
  });
  texts.forEach((text, i) => {
    const cell = text.parentElement;
    if (!cell || 'clipped' in cell.dataset === clipped[i]) return;
    if (clipped[i]) cell.dataset.clipped = '';
    else delete cell.dataset.clipped;
  });
}

function afterDraw() {
  const raised = measureColumns();
  markClippedNicks();
  return raised;
}

// Raises the floors to what the rows need. Every row each time: a cell can
// change width unannounced (text zoom, a late font). Every read before the
// one write, so the pass costs one layout.
// Reads the cells' boxes, not the row's resolved `grid-template-columns`:
// Firefox takes about 2ms per row to answer that.
function measureColumns() {
  const el = scroller.value;
  if (!el || compactMode.value) return false;
  const cs = getComputedStyle(el);
  const font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
  if (font !== nickColumnFont) {
    nickColumnFont = font;
    // Before the reads: a time cell fills its column, so under a stale floor
    // it would measure as that floor.
    resetColumnFloors();
  }
  let nickFloor = nickColumnFloor;
  let timeFloor = timeColumnFloor;
  for (const row of el.querySelectorAll(':scope > .line')) {
    const timeCell = row.firstElementChild;
    const nickCell = timeCell?.nextElementSibling;
    if (!timeCell?.classList.contains('time') || !nickCell?.classList.contains('prefix')) continue;
    // A list that is not laid out (its pane hidden) has no widths.
    const nickWidth = nickCell.getBoundingClientRect().width;
    const timeWidth = timeCell.getBoundingClientRect().width;
    if (timeWidth > timeFloor) timeFloor = timeWidth;
    if (nickWidth > nickFloor) nickFloor = nickWidth;
  }
  if (nickFloor > nickColumnFloor || timeFloor > timeColumnFloor) {
    setColumnFloors(nickFloor, timeFloor);
    return true;
  }
  return false;
}

// A nick's cell can change width with no row drawn (a display name or a rank
// arriving late), so the list's DOM is watched, at most once per frame.
let nickColumnObserver: MutationObserver | null = null;
let nickColumnFrame = 0;
function scheduleAfterDraw() {
  if (nickColumnFrame) return;
  nickColumnFrame = requestAnimationFrame(() => {
    nickColumnFrame = 0;
    // Wider columns rewrap the lines, and no draw follows to keep the bottom
    // pinned.
    const el = scroller.value;
    if (afterDraw() && el && stickToBottom.value) el.scrollTop = el.scrollHeight;
  });
}
// Ignored: the floors written to the list's own `style`, and a hover bar
// coming or going, which changes no cell's width.
function isBarNode(node: Node) {
  return (
    node.nodeType === Node.COMMENT_NODE || (node as Element).classList?.contains('row-actions')
  );
}
function onListMutation(records: MutationRecord[]) {
  const news = (r: MutationRecord) =>
    r.type === 'attributes'
      ? r.target !== scroller.value
      : r.type !== 'childList' ||
        ![...r.addedNodes, ...r.removedNodes].every((node) => isBarNode(node));
  if (records.some(news)) scheduleAfterDraw();
}
onMounted(() => {
  if (typeof MutationObserver === 'undefined' || !scroller.value) return;
  nickColumnObserver = new MutationObserver(onListMutation);
  // `class` and `style` too: a name can turn bold or italic with its text
  // unchanged.
  nickColumnObserver.observe(scroller.value, {
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['class', 'style'],
    subtree: true,
  });
});
onBeforeUnmount(() => {
  nickColumnObserver?.disconnect();
  if (nickColumnFrame) cancelAnimationFrame(nickColumnFrame);
});

// Consolidated runs the reader has opened (#1430). The sets outlive this
// list (composables/expandedRuns).
function isRunExpanded(run: readonly { key: string | number }[]): boolean {
  const sets = expandedRuns.value;
  if (sets.length === 0) return false;
  const open = sets.find((keys) => run.some((r) => keys.has(r.key)));
  if (!open) return false;
  // Mutated in place, untracked: the answer for this run is unchanged.
  for (const key of runKeys(run)) open.add(key);
  return true;
}

function openRun(rows: readonly RenderRow[]) {
  expandedRuns.value = [...expandedRuns.value, new Set(runKeys(rows))];
}

function closeRun(rows: readonly RenderRow[]) {
  expandedRuns.value = expandedRuns.value.filter((keys) => !rows.some((r) => keys.has(r.key)));
}

async function toggleRun(row: RenderRow, event: MouseEvent) {
  const rows = row.rows ?? [];
  if (rows.length === 0) return;
  const line = (event.currentTarget as HTMLElement | null)?.closest<HTMLElement>('.line');
  const wasPinned = stickToBottom.value;
  if (row.expanded) closeRun(rows);
  else openRun(rows);
  await nextTick();
  const el = scroller.value;
  if (!el) return;
  // A reader at the bottom follows the new rows down, but never so far that
  // the summary they clicked leaves the top of the view.
  if (wasPinned && line?.isConnected) {
    const above = line.getBoundingClientRect().top - el.getBoundingClientRect().top;
    el.scrollTop = Math.min(el.scrollHeight - el.clientHeight, el.scrollTop + above);
  }
  // No scroll event fires when the list grows: a reader left short of the
  // bottom would still count as pinned, and the next line would pull them off.
  stickToBottom.value = el.scrollHeight - el.scrollTop - el.clientHeight < 30;
  setStuckToBottom(stickToBottom.value);
}

// Shows or hides a deleted line's text (#1593). Scroll handling as toggleRun.
async function toggleDeleted(m: ChatMessage, event: MouseEvent) {
  if (m.id == null) return;
  const line = (event.currentTarget as HTMLElement | null)?.closest<HTMLElement>('.line');
  const wasPinned = stickToBottom.value;
  redactions.toggleRevealed(m.id);
  await nextTick();
  const el = scroller.value;
  if (!el) return;
  if (wasPinned && line?.isConnected) {
    const above = line.getBoundingClientRect().top - el.getBoundingClientRect().top;
    el.scrollTop = Math.min(el.scrollHeight - el.clientHeight, el.scrollTop + above);
  }
  stickToBottom.value = el.scrollHeight - el.scrollTop - el.clientHeight < 30;
  setStuckToBottom(stickToBottom.value);
}
const { scrollToBottomToken, scrollToUnreadToken } = useScrollState();

// The "Jump to unread" button shows only while the marker is off-screen and
// unseen this visit, and stays until it is seen (#1697). Seen state resets on
// buffer switch.
let unreadDividerEl: HTMLElement | null = null;
let unreadObserver: IntersectionObserver | null = null;
let unreadSeen = false;
// The jump asked for is openAtUnread's, not the button's.
let unreadJumpOpening = false;
// The marker moved while nobody was at this client, so nobody has seen it.
let unreadMovedAway = false;
// The marker's place has been looked at this visit with the buffer's own
// lines in the list. A shell shows only a few live lines until its backlog
// lands, with the marker in view just above them; that does not count (#1611).
let unreadJudged = false;

// A jump's slice on a shell counts as hydrated once it is in.
function unhydrated(): boolean {
  const b = buffer.value;
  return !!b?.unseeded && (!b.detached || awaitingSlice.value);
}
// A jump was asked for on a shell and its slice has not landed. Not the
// store's loadingHistory, which is up again when the pager fetches an older page.
const awaitingSlice = ref(false);
// A judgment was put off for a shell's lines this visit.
let unreadPutOff = false;

function evaluateUnread(entry: IntersectionObserverEntry): void {
  // Unattended: a divider that mounts in view has been seen by nobody.
  // checkUnreadOnReturn settles it.
  if (!isAttended()) return;
  // A shell's stray lines are not the buffer: judgeUnread settles it when the
  // backlog lands.
  if (unhydrated()) {
    unreadPutOff = true;
    return;
  }
  unreadJudged = true;
  const standIn = unreadIsStandIn();
  if (entry.isIntersecting && !standIn) {
    unreadSeen = true;
    setUnreadAnchor(null);
    return;
  }
  // Once seen this visit, new messages pushing the divider off the top must
  // not bring the button back (#246).
  if (unreadSeen) {
    setUnreadAnchor(null);
    return;
  }
  const top = entry.boundingClientRect.top;
  const rootTop = entry.rootBounds?.top ?? scroller.value?.getBoundingClientRect().top ?? 0;
  setUnreadAnchor(standIn || top < rootTop ? 'up' : 'down');
}

// The observer's first callback can come after new messages have pushed the
// marker off-screen, which would wrongly surface the button (#246), so seen is
// seeded from geometry once the entry scroll settles.
function seedUnreadSeen(): void {
  if (!isAttended()) return;
  if (unhydrated()) {
    unreadPutOff = true;
    return;
  }
  const el = scroller.value;
  const divider = unreadDividerEl;
  if (!el || !divider) return;
  const er = el.getBoundingClientRect();
  const dr = divider.getBoundingClientRect();
  if (dr.bottom > er.top && dr.top < er.bottom && !unreadIsStandIn()) {
    unreadJudged = true;
    unreadSeen = true;
    setUnreadAnchor(null);
  }
}

// Run once the backlog has landed and the list is at its tail. The observer
// reports nothing for a marker that was off screen and still is, and the
// scroll reset with the new rows has just taken the button down (#1611).
function judgeUnread(): void {
  if (unreadJudged || !isAttended() || unhydrated()) return;
  const el = scroller.value;
  const divider = unreadDividerEl;
  if (!el || !divider) return;
  unreadJudged = true;
  // Discards what the observer saw over a shell's lines. Only then: on a
  // buffer that came with its rows, an undelivered sighting is real.
  if (unreadPutOff) unreadObserver?.takeRecords();
  unreadPutOff = false;
  const er = el.getBoundingClientRect();
  const dr = divider.getBoundingClientRect();
  const standIn = unreadIsStandIn();
  if (dr.bottom > er.top && dr.top < er.bottom && !standIn) {
    unreadSeen = true;
    setUnreadAnchor(null);
    return;
  }
  if (unreadSeen) return;
  setUnreadAnchor(standIn || dr.top < er.top ? 'up' : 'down');
}

// On return to this client (useAttention): a marker that moved during the
// absence has been seen by nobody, so the seen state starts over.
function checkUnreadOnReturn(): void {
  if (unreadJudged && !unreadMovedAway) return;
  unreadMovedAway = false;
  unreadSeen = false;
  unreadJudged = false;
  judgeUnread();
}

// Function ref: the element on mount, null on unmount. Keeps the observer on
// the live element across re-renders.
function setUnreadDividerEl(el: Element | ComponentPublicInstance | null): void {
  const next = el instanceof HTMLElement ? el : null;
  if (next === unreadDividerEl) return;
  if (unreadDividerEl && unreadObserver) unreadObserver.unobserve(unreadDividerEl);
  unreadDividerEl = next;
  if (next && unreadObserver) unreadObserver.observe(next);
  else if (!next) setUnreadAnchor(null);
}

const buffer = computed(() => (networks.activeKey ? buffers.byKey(networks.activeKey) : null));

// The boundary the unread marker is drawn after, null when none.
const unreadDrawnAfter = computed<number | null>(
  () => renderRows.value.find((r) => r.divider === 'unread')?.after ?? null,
);
// The marker is standing in for one older than the rows held: it is drawn
// above the first of them, and seeing it there is not seeing the place it marks.
function unreadIsStandIn(): boolean {
  const buf = buffer.value;
  const after = unreadDrawnAfter.value;
  return (
    !!buf && after != null && !!buf.hasMoreOlder && buf.oldestId != null && buf.oldestId > after
  );
}

// The store holds rows in id order, which its paging cursors and unread
// boundary use. Shown by time (lib/messageOrder): a line fetched after the
// fact was stored after the rejoin it precedes. On-screen reads take this
// order; the pagers read the store's ends (buf.oldestId).
const stored = computed(() => orderByTime(buffer.value?.messages || []));
// What is drawn: the stored rows, then the unsent ones. Readers of the list's
// ends use `stored`: a pending row has no id, and as the tail it would hide
// every arrival above it.
const messages = computed(() =>
  pendingRows.value.length ? [...stored.value, ...pendingRows.value] : stored.value,
);

// Messages the network's send queue still holds (#1326), then the lines in
// this tab's outbox, as id-less rows at the foot of the list. The outbox stops
// showing a line once the server has announced it as its own. Not under a detached slice: they belong after the live tail.
const NO_PENDING: ChatMessage[] = [];
const pendingRowCache = new Map<string, ChatMessage>();
const pendingRows = computed((): ChatMessage[] => {
  const b = buffer.value;
  const queued = b && b.networkId != null ? networks.states[b.networkId]?.sendPending : null;
  const unsent = outboxHeld.value;
  if (!b || b.networkId == null || b.detached || !(queued?.length || unsent.length)) {
    pendingRowCache.clear();
    return NO_PENDING;
  }
  const networkId = b.networkId as number;
  const nick = networks.states[networkId]?.nick ?? '';
  const rows: ChatMessage[] = [];
  const seen = new Set<string>();
  const announced = new Set((queued ?? []).map((p) => p.key));
  const held: Array<PendingSend & { outboxId?: string; failed?: string }> = [
    ...(queued ?? []),
    ...unsent
      // One the server still shows from before a socket was lost is not shown twice.
      .filter((line) => line.networkId === networkId && !announced.has(line.id))
      .map((line) => ({
        ...line,
        kind: line.kind === 'message' ? ('privmsg' as const) : line.kind,
        outboxId: line.id,
      })),
  ];
  for (const p of held) {
    if (buffers.findByTarget(networkId, p.target) !== b) continue;
    // One object per held message, so its row is not rebuilt each time
    // something else about the network changes.
    const key = `${networks.activeKey}|${p.id}|${nick}|${p.failed ?? ''}`;
    seen.add(key);
    let row = pendingRowCache.get(key);
    if (!row) {
      row = {
        networkId,
        target: b.target,
        type: p.kind === 'privmsg' ? 'message' : p.kind,
        nick,
        text: p.text,
        time: p.at ?? new Date().toISOString(),
        self: true,
        pending: !p.failed,
        ...(p.outboxId ? { outboxId: p.outboxId } : {}),
        ...(p.failed ? { notSent: p.failed } : {}),
      };
      pendingRowCache.set(key, row);
    }
    rows.push(row);
  }
  for (const key of pendingRowCache.keys()) if (!seen.has(key)) pendingRowCache.delete(key);
  return rows.length ? rows : NO_PENDING;
});

// An empty list on an unhydrated or mid-fetch buffer is loading, not empty.
// Empty lists only: loadingHistory is also true during scrollback paging,
// where a notice above the viewport would shift scrollTop.
const initialLoading = computed(() => {
  const b = buffer.value;
  if (!b || b.networkId == null || stored.value.length) return false;
  return b.loadingHistory || b.unseeded || b.pendingRefetch;
});

// The app-scoped system buffer has no network.
const selfNickRaw = computed(() => {
  const b = buffer.value;
  return (b && b.networkId != null ? networks.states[b.networkId]?.nick : null) || null;
});
// Lowercased for smartHidesMode and the nick splitter's set. Comparing a nick
// against the user's own goes through nickIsSelf, which folds by casemapping.
const selfLower = computed(() => selfNickRaw.value?.toLowerCase() ?? null);

const nickSet = computed((): Set<string> => {
  const b = buffer.value;
  const set = new Set<string>();
  if (!b) return set;
  for (const mem of b.members || []) {
    const n = typeof mem === 'string' ? mem : mem.nick;
    if (n) set.add(n);
  }
  if (b.target && !isChannelTarget(b.target) && !b.target.startsWith(':server:')) {
    // In a `=nick` DCC chat the speaker is the peer: adding `=bob` would
    // colour the sigil and make it a mention candidate.
    set.add(dccChatPeer(b.target));
  }
  const sn = b.networkId != null ? networks.states[b.networkId]?.nick : undefined;
  if (sn) set.add(sn);
  return set;
});

// Compact rows from a day other than today carry the date before the time
// (look.buffer.date_format_modern; empty = never).
const compactDateFormat = computed(() =>
  compactMode.value ? String(settings.effective('look.buffer.date_format_modern') ?? '') : '',
);
function time(iso: string | undefined): string {
  const t = formatTimestamp(iso ?? '', (tsFormat.value as string) ?? '');
  const dateFmt = compactDateFormat.value;
  if (!t || !dateFmt || !iso) return t;
  if (formatDate(iso) === today.value) return t;
  return `${formatTimestamp(iso, dateFmt)} ${t}`;
}

// A timestamp's date and time, for its tooltip (#1709): the row shows only the
// time, so far up a buffer nothing says which day it is. In the user's date
// format (look.buffer.date_format), like every date outside the list.
function dateTitle(iso: string | undefined): string | undefined {
  // Read as the row's own time() reads it: a time with no zone is local there,
  // and UTC to userDateTime.
  const at = iso ? new Date(iso) : null;
  if (!at || Number.isNaN(at.getTime())) return undefined;
  return userDateTime(at.toISOString()) || undefined;
}

// A line's time on its author's clock, where their time zone is known (#1450).
// Not on a relayed author's: the zone would be that of whoever shares their
// nick here.
function theirTime(m: ChatMessage): string | undefined {
  if (!m.nick || m.self || m.relayBot) return undefined;
  if (m.type !== 'message' && m.type !== 'action' && m.type !== 'notice') return undefined;
  const zone = networks.metadataFor(buffer.value?.networkId, m.nick)?.tz;
  return zone
    ? theirTimeTitle(m.nick, m.time, zone, is12Hour(tsFormat.value as string), dateFormat.value)
    : undefined;
}

// A timestamp's tooltip: the line's date and time, then its author's own time.
function timeTitle(m: ChatMessage | undefined): string | undefined {
  if (!m) return undefined;
  const lines = [dateTitle(m.time), theirTime(m)].filter(Boolean);
  return lines.length ? lines.join('\n') : undefined;
}

function onUnclearClick(): void {
  const b = buffer.value;
  if (!b || b.networkId == null) return;
  buffers.unclearBuffer(b.networkId, b.target);
}

function rowClass(row: RenderRow) {
  const m = row.m;
  return {
    [`type-${m?.type}`]: true,
    self: m?.self,
    pending: !!m?.pending,
    alt: row.alt,
    highlight: !!row.highlight && !row.nohilight,
    'cont-author': !!row.continuationAuthor,
    'cont-time': !!row.continuationTime,
    selected: !!row.selected,
  };
}

// The ignore modal and the reply hand-off live here so the action callbacks
// need not know which view they are in (#117).
const messageActions = useMessageActions();
const ignoreTarget = ref<IgnoreTarget | null>(null);

function eligibleForActions(m: ChatMessage | undefined | null): boolean {
  if (!m || m.id == null) return false;
  return m.type === 'message' || m.type === 'action' || m.type === 'notice';
}

function nickRow(m: ChatMessage | undefined): boolean {
  return m?.type === 'message' || m?.type === 'notice';
}
// The head that carries the NickRef, its glyph and menu, and the author's tile.
function nickHead(m: ChatMessage | undefined): boolean {
  return m?.type === 'message';
}

function compactHead(m: ChatMessage | undefined): boolean {
  return compactMode.value && headedType(m?.type);
}

// The standard layout's prefix, except on the server buffer's text, whose `--`
// is a column marker: the network's name instead, as the apps caption it.
function headCaption(m: ChatMessage | undefined): string {
  if (m?.type === 'motd') {
    const id = buffer.value?.networkId;
    return (id != null ? networks.networkById(id)?.name : null) || 'Server';
  }
  return prefixText(m);
}

function headStyle(m: ChatMessage | undefined): CSSProperties | null {
  if (m?.type === 'motd') {
    const c = nicks.color(headCaption(m));
    return c ? { color: c } : null;
  }
  return prefixStyle(m);
}

// The caption where there is no nick, so two networks' system lines never
// share a head.
function headAuthor(m: ChatMessage | undefined): string {
  return nickRow(m) ? (m?.nick ?? '') : headCaption(m);
}

// Null draws the author's tile.
function avatarMark(m: ChatMessage | undefined): 'notice' | 'server' | null {
  if (nickHead(m)) return null;
  return m?.type === 'notice' ? 'notice' : 'server';
}

// A placeholder tile is not a person: the tap falls through to the row.
function onAvatarClick(e: MouseEvent, m: ChatMessage | undefined): void {
  if (!nickHead(m)) return;
  e.stopPropagation();
  e.preventDefault();
  onNickMenu(e, m?.nick, m);
}

// One context for every row: the handlers read `buffer.value` at call time.
const actionContext: MessageContext = {
  get networkId() {
    return buffer.value?.networkId ?? 0;
  },
  onReply: (msg) => {
    if (!msg.nick) return;
    // A line with a msgid gets a real reply (#993), sent with the next line. The
    // composer addresses them either way, for clients without replies.
    const key = networks.activeKey;
    // Own line (#997) or a DM (#1015): no `nick: ` address, so the reply tag is all
    // there is, and the network must still carry one at click time (buildItems
    // snapshots). A pending addressed reply to someone else is cancelled first,
    // or this one would go out still addressed to them.
    const unaddressed = !!msg.self || privateTarget(msg.target);
    const started =
      !!key && replyable(msg) && (!unaddressed || replyTagsGoOut(msg.networkId ?? msg.network_id));
    if (unaddressed && started && replies.forKey(key)?.addressed) cancelComposerReply();
    if (started) {
      replies.start(key, {
        messageId: msg.id as number,
        nick: msg.nick,
        type: msg.type ?? 'message',
        text: (msg.text as string | undefined) ?? '',
        self: !!msg.self,
      });
    }
    if (!unaddressed) addressNick(msg.nick);
    else if (started) focusComposer();
  },
  // Quote (#1119). The row is the displayed one, already unwrapped; unwrapping
  // it again would misread a bridge's reply whose address was stripped.
  onQuote: (msg) => {
    if (!msg.nick) return;
    quoteInComposer({
      nick: msg.nick,
      type: msg.type,
      text: (msg.text as string | undefined) ?? '',
    });
  },
  onIgnore: (msg) => {
    const { user, host } = parseUserHost(msg.userhost);
    ignoreTarget.value = {
      nick: msg.nick,
      user,
      host,
      networkId: buffer.value?.networkId ?? undefined,
    };
  },
};

// Only on a network: the system buffer's ids are their own sequence (see
// reactions.noteFromEvents).
function reactable(m: ChatMessage): boolean {
  return (
    m.id != null &&
    m.networkId != null &&
    (m.type === 'message' || m.type === 'action' || m.type === 'notice')
  );
}

function actionsFor(m: ChatMessage | undefined | null): MessageAction[] {
  if (!m) return [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return messageActions.buildActions(m as any);
}

function runAction(key: MessageActionKey, m: ChatMessage | undefined | null): void {
  if (!m) return;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  messageActions.run(key, m as any, actionContext);
}

// The hover bar is drawn only for the rows in use (#1639): the one under the
// pointer and the one holding keyboard focus.
const hoverRowId = ref<number | null>(null);
const focusRowId = ref<number | null>(null);
provide(ROWS_IN_USE, { hover: hoverRowId, focus: focusRowId });
const barsOn = computed(() => canHover.value && hoverActions.value);
watch(barsOn, (on) => {
  // The pointer may already be on a row.
  if (on) return hoverAfterMove();
  hoverRowId.value = null;
  focusRowId.value = null;
});
function rowIdAt(target: EventTarget | null): number | null {
  const row = target instanceof Element ? target.closest('.line[data-msg-id]') : null;
  if (!row || row.parentElement !== scroller.value) return null;
  const id = Number((row as HTMLElement).dataset.msgId);
  return Number.isFinite(id) ? id : null;
}
// Where the pointer last was, for when the list moves under it.
let pointerX = -1;
let pointerY = -1;
// A touch on a screen that also has a mouse hovers nothing: its tap opens the
// menu (onMessageRowClick).
let lastPointerType = '';
// While a bar button is held its bar stays: a bar redrawn mid-press is other
// buttons, and the click would land on none.
let barPressed = false;
function onListPointerDown(e: PointerEvent) {
  lastPointerType = e.pointerType;
  // A right click, or the Mac's Control-click.
  selectedAtPress = e.button === 2 || e.ctrlKey ? onSelection(e.clientX, e.clientY) : null;
  if (!(e.target as Element | null)?.closest?.('.row-actions')) return;
  barPressed = true;
  const done = () => {
    window.removeEventListener('pointerup', done, true);
    window.removeEventListener('pointercancel', done, true);
    barPressed = false;
    // After the click the press ends in.
    hoverAfterMove();
  };
  window.addEventListener('pointerup', done, true);
  window.addEventListener('pointercancel', done, true);
}
function onListPointer(e: PointerEvent) {
  if (e.pointerType === 'touch') return;
  pointerX = e.clientX;
  pointerY = e.clientY;
  if (!barsOn.value || barPressed) return;
  const id = rowIdAt(e.target);
  if (id !== hoverRowId.value) hoverRowId.value = id;
}
function onListPointerLeave() {
  pointerX = pointerY = -1;
  if (!barPressed) hoverRowId.value = null;
}
// Rows can move under a still pointer (new line, wheel or key scroll, buffer
// switch) with no pointer event.
let hoverFrame = 0;
function hoverAfterMove() {
  if (hoverFrame || (pointerX < 0 && hoverRowId.value == null)) return;
  hoverFrame = requestAnimationFrame(() => {
    hoverFrame = 0;
    if (barPressed) return;
    if (pointerX < 0 || !barsOn.value) {
      hoverRowId.value = null;
      return;
    }
    const id = rowIdAt(document.elementFromPoint(pointerX, pointerY));
    if (id !== hoverRowId.value) hoverRowId.value = id;
  });
}
onBeforeUnmount(() => {
  if (hoverFrame) cancelAnimationFrame(hoverFrame);
});
// Only :focus-visible: a click on a link focuses it too, and its row's bar
// would stay up after the pointer left.
function onListFocusIn(e: FocusEvent) {
  const at = e.target as Element | null;
  const id = barsOn.value && at?.matches(':focus-visible') ? rowIdAt(at) : null;
  if (id !== focusRowId.value) focusRowId.value = id;
}
// relatedTarget, not the current focus: between the two events focus is nowhere,
// and the bar would be gone before the Tab headed for it lands.
function onListFocusOut(e: FocusEvent) {
  if (focusRowId.value != null && rowIdAt(e.relatedTarget) !== focusRowId.value) {
    focusRowId.value = null;
  }
}

// A tap opens the message menu (#392). A mouse click does not, hover bar on or
// off: a mouse has the right click (#1724). Only a mouse: a pen, and a click
// with no press before it (assistive tech), have no other way to the menu.
function onMessageRowClick(e: MouseEvent, m: ChatMessage | undefined | null): void {
  // Used up by its click: the next click with no press is not this mouse's.
  const by = lastPointerType;
  lastPointerType = '';
  if (canHover.value && by === 'mouse') {
    // The menu spares a mouse press on its trigger, for the click to toggle it
    // closed. A menu a tap opened on this row is closed by that click here.
    if (contextMenu.state.open && contextMenu.state.triggerEl === e.currentTarget) {
      contextMenu.close();
    }
    return;
  }
  if (m?.outboxId) {
    openOutboxMenu(e, m, e.currentTarget as Element);
    return;
  }
  if (!eligibleForActions(m)) return;
  // A click on a link follows the link. Nick clicks never reach here: NickRef
  // stops propagation.
  if ((e.target as Element | null)?.closest('a')) return;
  const sel = window.getSelection();
  if (sel && !sel.isCollapsed) return;
  selectedMessageId.value = m?.id ?? null;
  // The row as trigger: a second tap on the same message toggles the menu closed.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  messageActions.openMenu(
    m as any,
    actionContext,
    e.clientX,
    e.clientY,
    e.currentTarget as Element,
  );
}

// Right-click menus (#1710). Selection is sampled at pointerdown: on a Mac the
// right click selects the word under the pointer before `contextmenu`. Only a
// selection under the pointer counts: the browser's menu over a link leaves the
// link selected. Null when no press came first (the keyboard's menu key).
// The browser keeps its own menu over selected text, a link or media, and on
// touch, where a long press selects text.
let selectedAtPress: boolean | null = null;
// True while a right-click opens a nick's menu.
let nickRightClick = false;
let browserMenu = false;
function listSelection(): Selection | null {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount || !scroller.value) return null;
  return sel.getRangeAt(0).intersectsNode(scroller.value) ? sel : null;
}
function onSelection(x: number, y: number): boolean {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed) return false;
  // Closes the gap between line boxes.
  const gap = 3;
  for (let i = 0; i < sel.rangeCount; i++) {
    for (const box of sel.getRangeAt(i).getClientRects()) {
      if (x < box.left || x > box.right) continue;
      if (y >= box.top - gap && y <= box.bottom + gap) return true;
    }
  }
  return false;
}
// Runs ahead of the row's handler to settle whose menu it is, and handles every
// nick, folded joins included.
function onListContextMenu(e: MouseEvent): void {
  const selected = selectedAtPress ?? listSelection() !== null;
  selectedAtPress = null;
  const at = e.target instanceof Element ? e.target : null;
  const nick = at?.closest('.nick-ref.interactive, .msg-nick, .nick-avatar.interactive');
  const touch = ((e as PointerEvent).pointerType || lastPointerType) === 'touch';
  browserMenu = touch || selected || (!nick && !!at?.closest('a, img, video, audio'));
  // Ours may still be up: a press on the line that opened it doesn't close it.
  if (browserMenu) contextMenu.close();
  if (browserMenu || !nick) return;
  e.preventDefault();
  e.stopPropagation();
  listSelection()?.removeAllRanges();
  // Its left-click menu, by way of its own click handler.
  nickRightClick = true;
  nick.dispatchEvent(
    new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      clientX: e.clientX,
      clientY: e.clientY,
    }),
  );
  nickRightClick = false;
}
// A line still in the outbox has no id and none of a message's actions. It
// can be dropped, and sent again once it has failed.
function retryLine(m: ChatMessage | undefined | null): void {
  if (m?.outboxId) retryOutboxLine(m.outboxId);
}
function discardLine(m: ChatMessage | undefined | null): void {
  if (m?.outboxId) discardOutboxLine(m.outboxId);
}
function openOutboxMenu(e: MouseEvent, m: ChatMessage, triggerEl: Element | null = null): void {
  contextMenu.open(
    [
      ...(m.notSent ? [{ label: 'Retry', icon: RotateCwIcon, onClick: () => retryLine(m) }] : []),
      { label: 'Discard', icon: TrashIcon, onClick: () => discardLine(m) },
    ],
    e.clientX,
    e.clientY,
    triggerEl,
  );
}

function onMessageRowContextMenu(e: MouseEvent, m: ChatMessage | undefined | null): void {
  if (!browserMenu && m?.outboxId) {
    e.preventDefault();
    openOutboxMenu(e, m);
    return;
  }
  if (browserMenu || !eligibleForActions(m)) return;
  e.preventDefault();
  // The right click itself selected a word, which would stay lit behind the menu.
  listSelection()?.removeAllRanges();
  selectedMessageId.value = m?.id ?? null;
  // No trigger: a second right-click moves the menu instead of toggling it.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  messageActions.openMenu(m as any, actionContext, e.clientX, e.clientY);
}

const memberActions = useMemberActions();
const contextMenu = useContextMenu();
const whois = useWhoisStore();

watch(
  () => contextMenu.state.open,
  (open) => {
    if (!open) selectedMessageId.value = null;
  },
);

const showModePrefix = computed(() => !!settings.effective('look.nick.show_mode_prefix'));

// Folded by the network's casemapping (#1425): under rfc1459 `foo[m]` and
// `foo{m}` are one nick.
function nickMember(nick: string): BufferMember | undefined {
  const b = buffer.value;
  if (!b || !nick) return undefined;
  const fold = folderFor(b.networkId);
  const folded = fold(nick);
  return b.members?.find((m) => m.nick === nick || fold(m.nick) === folded);
}

const selfModes = computed<string[]>(() => {
  const me = selfNickRaw.value ? nickMember(selfNickRaw.value) : undefined;
  return me && Array.isArray(me.modes) ? me.modes : [];
});

const memberPrefix = computed(() => networks.prefixFor(buffer.value?.networkId));

// Channel buffers only. Undefined when the speaker isn't a current member.
// Runs per row at render, so the setting check comes first.
function authorModes(m: ChatMessage | undefined): string[] | undefined {
  if (!showModePrefix.value || !m?.nick) return undefined;
  // A relayed name isn't a channel member: a nicklist hit would be a spelling
  // coincidence.
  if (m.relayBot) return undefined;
  const b = buffer.value;
  if (!b || !isChannelTarget(b.target)) return undefined;
  return nickMember(m.nick)?.modes;
}

function nickIsSelf(member: MemberLike | string): boolean {
  const nick = typeof member === 'string' ? member : member.nick;
  return sameName(buffer.value?.networkId, nick, selfNickRaw.value);
}

function nickMenuContext(): MemberContext {
  return {
    networkId: buffer.value?.networkId ?? 0,
    isSelf: nickIsSelf,
    onIgnore: (member) => {
      const nick = typeof member === 'string' ? member : member.nick;
      ignoreTarget.value = {
        nick,
        user: typeof member === 'string' ? null : (member.user ?? null),
        host: typeof member === 'string' ? null : (member.host ?? null),
        networkId: buffer.value?.networkId ?? undefined,
      };
    },
    channel: buffer.value?.target ?? null,
    selfModes: selfModes.value,
  };
}

// `m` recovers a userhost for a speaker no longer in the member list. Omit it
// when the message's userhost is someone else's (the kicked user in a kick line).
function onNickMenu(e: MouseEvent, nick: string | undefined, m?: ChatMessage): void {
  if (!buffer.value) return;
  // The clicked element as trigger toggles the menu closed on a re-click. A
  // right-click passes none, so a second one moves the menu.
  const trigger = nickRightClick ? null : ((e.currentTarget as Element | null) ?? null);
  // A relayed speaker (#277) is not an IRC user: a trimmed menu aimed at the
  // relayed nick.
  if (m?.relayBot && nick && buffer.value.networkId != null) {
    openRelayNickMenu(
      nick,
      m.relayBot,
      buffer.value.networkId,
      e.clientX,
      e.clientY,
      trigger,
      !!m.relay,
    );
    return;
  }
  if (!nick) return;
  // The message's userhost keeps a departed speaker actionable.
  const member: MemberLike = nickMember(nick) ?? { nick, ...parseUserHost(m?.userhost) };
  memberActions.openMenuFor(member, nickMenuContext(), e.clientX, e.clientY, trigger);
}

// Menu for a relayed speaker (#277). View Profile opens the relay bot's: the
// only real IRC entity here.
function openRelayNickMenu(
  nick: string,
  bot: string,
  networkId: number,
  x: number,
  y: number,
  triggerEl: Element | null = null,
  // A RELAYMSG line (#1700): the network named this speaker, so there is no
  // chain to follow and a mark would land on whoever holds the name.
  named = false,
): void {
  const marked = relayBots.isRelay(networkId, nick);
  const items: ContextMenuItem[] = [
    { label: `Reply to ${nick}`, icon: MessageSquareReplyIcon, onClick: () => addressNick(nick) },
    {
      label: 'Copy Nickname',
      icon: CopyIcon,
      onClick: () => {
        navigator.clipboard?.writeText(nick).catch(() => {});
      },
    },
    { divider: true },
    {
      // Chained bridges (#801): a relayed name that is itself a bridge is in no
      // member list, so this is the only place to mark it.
      // Reads live state: re-marking a marked bot would upsert an empty pattern
      // and drop a custom `/relay add <nick> <pattern>` template.
      label: marked ? 'Unmark relay bot' : 'Mark relay bot',
      icon: SatelliteDishIcon,
      onClick: () => relayBots.setRelay(networkId, nick, !marked),
    },
    {
      label: 'View Profile…',
      icon: IdCardIcon,
      onClick: () => whois.openViewer(networkId, bot),
    },
  ];
  contextMenu.open(
    named ? items.filter((item) => item.icon !== SatelliteDishIcon) : items,
    x,
    y,
    triggerEl,
  );
}

// The standard layout's `[source]` tag for a relayed line (#277), from its
// envelope or the bot's mark (#1620).
function relayLabel(m: ChatMessage | undefined): string {
  return m?.relaySource || '';
}

// A RELAYMSG name (#1700) is anyone's to take on the far side, so it is never
// the user. Undefined leaves it to the name.
function relaySelf(m: ChatMessage | undefined): boolean | undefined {
  return m?.relay ? false : undefined;
}

// A marked bot's /me, drawn as the speaker's (#1684); a deleted one is its
// placeholder.
function relayedAction(m: ChatMessage | undefined): boolean {
  return m?.type === 'action' && !!m.relayBot && !m.redaction;
}

// Four characters, or the whole label when shorter: a fixed 4ch floor padded
// `Web` and left a gap ahead of the time.
function relaySourceFloor(source: string): string {
  return `${Math.min(4, [...source].length)}ch`;
}

// A mention's nick is not the row's author, so no userhost is passed.
function onMentionMenu(nick: string, e: MouseEvent): void {
  onNickMenu(e, nick);
}

// Away is per network (#994). The server pseudo-buffer gets no presence markers.

const awayState = computed((): AwayState | null => {
  const b = buffer.value;
  if (!b || b.networkId == null || b.target.startsWith(':server:')) return null;
  return networks.states[b.networkId]?.away || null;
});

// Away/back markers hide 30 min after backAt; the minute-ticking `now` drives
// it without a new message.
const now = ref(Date.now());
// Today's date, for rows that print theirs when it differs. Reactive: a row
// draws again only when something it read changes.
const today = computed(() => formatDate(new Date(now.value).toISOString()));
let nowTimer: ReturnType<typeof setInterval> | null = null;
// The day turns at midnight, not up to a minute late.
let midnightTimer: ReturnType<typeof setTimeout> | null = null;
function armMidnight() {
  const next = new Date();
  next.setHours(24, 0, 0, 50);
  midnightTimer = setTimeout(() => {
    now.value = Date.now();
    armMidnight();
  }, next.getTime() - Date.now());
}

const { compactMode, modeWords, renderRows, showAvatars, showEventHost, showJoinAccount } =
  useRenderRows({
    buffer,
    messages,
    selfLower,
    selectedMessageId,
    awayState,
    now,
    isMobile,
    replyQuote,
    nickIsSelf,
    isRunExpanded,
    headAuthor,
    time,
  });

// After every draw: a wider nick may have widened the column.
watch(renderRows, afterDraw, { flush: 'post' });
// Rows drawn can be rows moved, with no scroll to say so.
watch(renderRows, hoverAfterMove, { flush: 'post' });
onMounted(afterDraw);
// A font change draws no row, but a floor in the old font's pixels is wrong.
watch(
  () => [
    settings.effective('look.font.family'),
    settings.effective('look.font.base'),
    settings.effective('look.font.size'),
    settings.effective('look.font.weight'),
  ],
  () => void nextTick(afterDraw),
  { flush: 'post' },
);
// The floors were measured in the old time format. Flushed before the rows
// draw, so they are measured in the new one.
watch(tsFormat, () => {
  resetColumnFloors();
  void nextTick(afterDraw);
});
// The floors were measured under the old limits.
watch(
  () => [nickColumnMin.value, nickColumnMax.value],
  () => {
    resetColumnFloors();
    void nextTick(afterDraw);
  },
  { flush: 'post' },
);

// The unread marker moved under a reader. Scroll anchoring is off (see
// `overflow-anchor`), so pin the top visible row, except at the tail or across
// a buffer switch. The new marker is unseen: the visit's seen state restarts.
watch(
  [() => networks.activeKey, () => unreadDrawnAfter.value],
  ([key, after], [prevKey, prevAfter]) => {
    if (key !== prevKey || after === prevAfter || after == null || prevAfter == null) return;
    if (isAttended()) {
      unreadSeen = false;
      unreadJudged = false;
      void nextTick(judgeUnread);
    } else {
      unreadMovedAway = true;
    }
    const el = scroller.value;
    if (!el || stickToBottom.value) return;
    const anchorId = topVisibleMessageId(el);
    if (anchorId != null) void pinAnchorRow(el, anchorId, false);
  },
  { flush: 'pre' },
);

// Tells the store whether the unread divider is on screen (lib/unreadDivider).
// The one held from before an absence does not count. On unmount, null returns
// the store to its own rule.
const drawsUnreadDivider = computed(() =>
  renderRows.value.some((r) => r.divider === 'unread' && !r.held),
);
watch(
  () => [networks.activeKey, drawsUnreadDivider.value] as const,
  ([key, on]) => {
    if (key) setUnreadDividerShown(key, on);
    // The held marker does not come back if the row that took it is hidden later.
    if (on && buffer.value) buffer.value.dividerHeldId = null;
  },
  { immediate: true },
);
onBeforeUnmount(() => {
  if (networks.activeKey) setUnreadDividerShown(networks.activeKey, null);
});

// The origin network's name for a system-buffer line (#355), or null when
// network-agnostic. Resolved by id so a rename shows live; the `net:<name>`
// scope is the fallback for rows without an id or a deleted network.
function systemNetworkName(m: ChatMessage | undefined): string | null {
  if (m?.type !== 'system') return null;
  const id = m.originNetworkId;
  if (typeof id === 'number') {
    const name = networks.networkById(id)?.name;
    if (name) return name;
  }
  const scope = m.scope;
  if (typeof scope === 'string' && scope.startsWith('net:')) {
    return scope.slice('net:'.length) || null;
  }
  return null;
}

// Column 2: the nick for chat lines, a mark (-->, <--, --, !!) for events.
function prefixText(m: ChatMessage | undefined): string {
  if (!m) return '';

  switch (m.type) {
    case 'message':
      return m.nick ?? '';
    case 'action':
      return '*';
    case 'notice':
      return `-${m.nick ?? ''}-`;
    case 'system':
      return systemNetworkName(m) ?? 'System';
    default:
      // The same marks a text log writes.
      return eventMark(m.type);
  }
}

// The ` (user@host)` suffix for a presence line (#322), or '' when the setting
// is off or either half is missing: a half-mask reads worse than nothing. On a chghost line this is
// the old mask, as in weechat's "nick (old) has changed host to new".
function eventHostSuffix(m: ChatMessage | undefined): string {
  if (!showEventHost.value) return '';
  const { user, host } = parseUserHost(m?.userhost);
  if (!user || !host) return '';
  return ` (${user}@${host})`;
}

// The post-change mask on a chghost line (#591). Joined with `@` only when both
// halves exist, as the server's CHGHOST handler does.
function chghostMask(m: ChatMessage | undefined): string {
  const ident = m?.newIdent || '';
  const host = m?.newHost || '';
  return ident && host ? `${ident}@${host}` : host || ident;
}

// The joining user's services account, from extended-join (#508), in weechat's
// `[account]` slot. A logged-out user (`*`, stored as null) shows nothing.
function joinAccountSuffix(m: ChatMessage | undefined): string {
  if (!showJoinAccount.value) return '';
  return m?.account ? ` [${m.account}]` : '';
}

function prefixClass(m: ChatMessage | undefined) {
  return {
    nick: nickRow(m),
    'action-marker': m?.type === 'action',
    italic: m?.type === 'action' && actionItalic.value,
    self: m?.self,
    'e2e-warn': m?.type === 'e2e' && m?.level === 'warn',
    'ctcp-warn': m?.type === 'ctcp' && m?.level === 'warn',
    [`p-${m?.type}`]: true,
  };
}

function prefixStyle(m: ChatMessage | undefined): CSSProperties | null {
  if (m && nickRow(m)) {
    if (m.self) return { color: selfColor.value as string };
    // A relayed author is someone on another network (see NickRef's `plain`).
    const c = nicks.color(m.nick ?? '', m.relayBot ? null : buffer.value?.networkId);
    return c ? { color: c } : null;
  }
  // A system-buffer line's network name takes a nick color (#355).
  const netName = systemNetworkName(m);
  if (netName) {
    const c = nicks.color(netName);
    return c ? { color: c } : null;
  }
  return null;
}

function bodyClass(m: ChatMessage | undefined) {
  return {
    italic: m?.type === 'action' && actionItalic.value,
    own: m?.type === 'message' && !!m.self,
    'meta-body': m?.type !== 'message' && m?.type !== 'action' && m?.type !== 'notice',
  };
}

// Line types whose body is `m.text`, split through the nick-coloring helper.
function hasInlineText(m: ChatMessage | undefined): boolean {
  return m?.type === 'message' || m?.type === 'notice' || m?.type === 'action';
}

// Caches each body's segments across list repaints. Weak keys by message: ids
// collide across buffers and would reuse stale reply/relay text.
const segmentsByMessage = new WeakMap<ChatMessage, ComputedRef<RenderSegment[]>>();

function textSegments(m: ChatMessage | undefined): RenderSegment[] {
  if (!m) return [];
  let segments = segmentsByMessage.get(m);
  if (!segments) {
    segments = computed(() => {
      // An action's body includes its author, unlike a plain message. Not a
      // relayed one's: the template draws that name (see relayedAction).
      const text = m.type === 'action' && !m.relayBot ? `${m.nick} ${m.text || ''}` : m.text || '';
      return nicks.splitText(
        text,
        nickSet.value,
        selfLower.value,
        buffer.value?.networkId,
      ) as RenderSegment[];
    });
    segmentsByMessage.set(m, segments);
  }
  return segments.value;
}

// A deleted line's words, split as a live line's are. No previews or attachments.
const revealedByMessage = new WeakMap<ChatMessage, ComputedRef<RenderSegment[]>>();
function revealedSegments(m: ChatMessage): RenderSegment[] {
  let segments = revealedByMessage.get(m);
  if (!segments) {
    segments = computed(() => {
      const words = m.revealedText ?? '';
      const actor = m.type === 'action' && !m.relayBot;
      const split = nicks.splitText(
        actor ? `${m.nick} ${words}` : words,
        nickSet.value,
        selfLower.value,
        buffer.value?.networkId,
      ) as RenderSegment[];
      // A relayed /me names its speaker as plain words: no member's colour.
      return m.type === 'action' && m.relayBot ? [{ text: `${m.nick} ` }, ...split] : split;
    });
    revealedByMessage.set(m, segments);
  }
  return segments.value;
}

// Copies a selection as a text log (#608), see lib/copyLog. Listens on the
// document: the composer keeps focus while the reader selects, and a copy is
// dispatched where the focus is.
const logContext: LogContext<ChatMessage> = {
  time,
  prefix: prefixText,
  nickPrefix: (m) => (showModePrefix.value ? prefixOf(authorModes(m), memberPrefix.value) : ''),
  hostSuffix: eventHostSuffix,
  accountSuffix: joinAccountSuffix,
  newMask: chghostMask,
  get modeWords() {
    return modeWords.value;
  },
  modePhrase: (g) => modePhrase(g, modeWords.value),
};

function onDocumentCopy(e: ClipboardEvent): void {
  const root = scroller.value;
  const selection = window.getSelection();
  if (!root || !e.clipboardData || !selection || selection.isCollapsed) return;
  // A field's own selection is the field's to copy. A number or email field
  // reports a null selection, so a copy from one is taken as its own.
  const field = e.target;
  if (
    (field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement) &&
    (field.selectionStart === null || field.selectionStart !== field.selectionEnd)
  ) {
    return;
  }
  // Only a selection wholly inside the list. Firefox can hold several ranges;
  // the log runs from the first one's start to the last one's end.
  const range = selection.getRangeAt(0).cloneRange();
  const tail = selection.getRangeAt(selection.rangeCount - 1);
  range.setEnd(tail.endContainer, tail.endOffset);
  if (range.collapsed || !root.contains(range.commonAncestorContainer)) return;
  const rows = renderRows.value;
  const picked = rowsInSelection(root, range);
  // The DOM and the rows disagree on what is drawn: leave the copy alone.
  if (picked.total !== rows.length) return;
  // Inside one cell the browser's text is the copy, less the line breaks a
  // triple-click adds (trimBlankEdges). Taking the copy over drops rich text,
  // so it is left alone when nothing was trimmed.
  if (picked.withinCell) {
    const text = selection.toString();
    const trimmed = trimBlankEdges(text);
    if (!trimmed || trimmed === text) return;
    e.clipboardData.setData('text/plain', trimmed);
    e.preventDefault();
    return;
  }
  const lines = picked.indexes
    .map((i) => logLine(rows[i]!, logContext))
    .filter((line): line is string => line !== null);
  if (!lines.length) return;
  e.clipboardData.setData('text/plain', lines.join('\n'));
  e.preventDefault();
}

// Opens the folded run holding the id, so a jump has a row to land on (#1430).
function openFoldedRun(id: number | string): boolean {
  const run = renderRows.value.find(
    (r) => r.consolidation && !r.expanded && r.rows?.some((x) => String(x.m?.id) === String(id)),
  );
  if (!run?.rows) return false;
  openRun(run.rows);
  return true;
}

function onReplyContextClick(parent: ReplyParent | null | undefined): void {
  const buf = buffer.value;
  if (!parent || !buf || buf.networkId == null) return;
  // Scrolls to the line if loaded, else loads a slice around it, as a search hit does.
  emitJumpIntent({
    kind: 'jump',
    networkId: buf.networkId,
    target: buf.target,
    messageId: parent.id,
  });
}

// vue-tsc can't narrow NickEntry | RenameEntry on g.kind in the template.
function asRename(item: NickEntry | RenameEntry): RenameEntry {
  return item as RenameEntry;
}
function asNick(item: NickEntry | RenameEntry): NickEntry {
  return item as NickEntry;
}

function requestMoreHistory() {
  const buf = buffer.value;
  if (!buf) return;
  if (!buf.hasMoreOlder || buf.loadingHistory) return;
  // A jump's slice is pending: an older page would be joined to rows it is not
  // next to. loadingHistory does not cover it: an older page already in flight
  // clears that flag when it lands.
  if (buf.pendingHistoryToken != null) return;
  if (buf.target.startsWith(':server:')) return;
  const before = buf.oldestId ?? buf.messages[0]?.id;
  // Without an anchor the server takes `before` as "latest" and returns rows
  // that can duplicate a live one.
  if (!before) return;
  // Past a /clear boundary every fetched row is hidden, so ensureViewportFilled
  // would page the whole history into memory. Detached views ignore the clear
  // filter and page freely.
  if (!ignoresClear(buf) && buf.clearedBeforeId > 0 && Number(before) <= buf.clearedBeforeId)
    return;
  buffers.setLoadingHistory(buf.networkId, buf.target, true);
  const sent = socketSend({
    type: 'history',
    networkId: buf.networkId,
    target: buf.target,
    before,
    limit: 100,
    countBy: historyCountBy(scopeOf(buf)),
  });
  // No socket, no reply to clear the flag.
  if (!sent) buffers.setLoadingHistory(buf.networkId, buf.target, false);
}

// Detached only: pages newer events onto the tail of a historical slice.
function requestNewerHistory() {
  const buf = buffer.value;
  if (!buf) return;
  if (buf.networkId == null) return;
  if (!buf.detached || !buf.hasMoreNewer || buf.loadingHistory) return;
  if (buf.target.startsWith(':server:')) return;
  const afterId = buf.newestId ?? buf.messages[buf.messages.length - 1]?.id;
  if (!afterId) return;
  buffers.setLoadingHistory(buf.networkId, buf.target, true);
  const sent = socketSend({
    type: 'history',
    mode: 'after',
    networkId: buf.networkId,
    target: buf.target,
    afterId,
    limit: 100,
    countBy: historyCountBy(scopeOf(buf)),
  });
  if (!sent) buffers.setLoadingHistory(buf.networkId, buf.target, false);
}

// The most rows to hold for a reader at the live tail. The ring alone can leave
// less than a screen where joins fold; capped because a buffer of nothing but
// joins folds to one line and never fills a screen.
const MAX_AT_TAIL = MAX_PER_BUFFER + 1500;

// At that many the list stops asking for more: the next live line would drop
// the page again.
function tailIsFull(): boolean {
  const buf = buffer.value;
  return !!buf && !buf.detached && stickToBottom.value && buf.messages.length >= MAX_AT_TAIL;
}

function maybeRequestHistory() {
  const el = scroller.value;
  if (!el) return;
  if (el.scrollTop > 80 || tailIsFull()) return;
  requestMoreHistory();
}

function maybeRequestNewer() {
  const el = scroller.value;
  if (!el) return;
  if (el.scrollHeight - el.scrollTop - el.clientHeight > 80) return;
  const buf = buffer.value;
  if (!buf || buf.networkId == null || !buf.detached || buf.loadingHistory) return;
  // A jump's slice is pending (requestMoreHistory): reattaching would take its place.
  if (buf.pendingHistoryToken != null) return;
  if (buf.target.startsWith(':server:')) return;
  if (buf.hasMoreNewer) {
    requestNewerHistory();
    return;
  }
  // Nothing newer server-side: rejoin live, which also refetches what arrived
  // while detached.
  buffers.reattachToLive(buf.networkId, buf.target);
}

// A backlog shorter than the viewport never overflows, so no scroll event can
// ask for more. Each prepend re-runs this until it overflows or history runs out.
function ensureViewportFilled() {
  const el = scroller.value;
  if (!el) return;
  if (el.scrollHeight > el.clientHeight || tailIsFull()) return;
  requestMoreHistory();
}

// Debounces maybeRequestHistory: trackpad inertia scrolls on past the prepend's
// scrollTop and would cascade fetches.
let pendingHistoryTimer: ReturnType<typeof setTimeout> | null = null;

// Last seen clientHeight. A resize can fire a scroll event before the
// ResizeObserver callback, and the new height against the old scrollTop reads
// as scrolled up. onScroll skips its stick-to-bottom math when the height
// changed, and the resize handler snaps instead.
let lastClientHeight = 0;

function onScroll() {
  const el = scroller.value;
  if (!el) return;
  hoverAfterMove();
  const ch = el.clientHeight;
  if (ch !== lastClientHeight) {
    lastClientHeight = ch;
    return;
  }
  stickToBottom.value = el.scrollHeight - el.scrollTop - el.clientHeight < 30;
  setStuckToBottom(stickToBottom.value);
  if (pendingHistoryTimer) clearTimeout(pendingHistoryTimer);
  pendingHistoryTimer = setTimeout(() => {
    pendingHistoryTimer = null;
    maybeRequestHistory();
    // Shares the debounce so both edges can't fire at once.
    maybeRequestNewer();
  }, 150);
}

// Lets go of the tail synchronously on an upward wheel: a live message can land
// before the scroll event and snap the reader back.
function onWheel(e: WheelEvent) {
  if (e.deltaY < 0) reachUp();
}

// With the tail full the list has stopped asking for older rows (tailIsFull)
// and may be too short for a scroll to ask, so this does.
function reachUp() {
  const el = scroller.value;
  if (el && el.scrollTop <= 80 && tailIsFull()) requestMoreHistory();
  stickToBottom.value = false;
  setStuckToBottom(false);
}

// The same for a finger pulling down on a full tail. No other touch: in a list too short to
// scroll, no scroll would put the reader back at the tail.
let touchFromY: number | null = null;
function onTouchStart(e: TouchEvent) {
  touchFromY = e.touches?.[0]?.clientY ?? null;
}
function onTouchMove(e: TouchEvent) {
  const y = e.touches?.[0]?.clientY;
  if (y == null || touchFromY == null || y - touchFromY < 10) return;
  if (tailIsFull() && buffer.value?.hasMoreOlder) reachUp();
}

function scrollToBottom() {
  const el = scroller.value;
  if (!el) return;
  el.scrollTop = el.scrollHeight;
}

// Unclearing trims the buffer to the newest page; land the viewport there too.
watch(
  () => buffer.value?.clearedBeforeId,
  async (next, prev) => {
    if ((prev ?? 0) > 0 && (next ?? 0) === 0 && buffer.value && !ignoresClear(buffer.value)) {
      stickToBottom.value = true;
      setStuckToBottom(true);
      await nextTick();
      scrollToBottom();
    }
  },
);

// Away/back markers come from awayState, not messages, so the messages watcher
// misses them. Follow the divider down when pinned to the bottom.
watch([() => awayState.value?.since, () => awayState.value?.backAt], async (next, prev) => {
  if (next[0] === prev?.[0] && next[1] === prev?.[1]) return;
  if (!stickToBottom.value) return;
  await nextTick();
  scrollToBottom();
});

// Skips an ignored sender's line and id-less ephemeral echoes (a /e2e line,
// command output) in the "N new" count.
function maybeBumpNewBelow() {
  const tail = stored.value[stored.value.length - 1] as ChatMessage | undefined;
  const nid = buffer.value?.networkId;
  const tailIgnored =
    tail &&
    !tail.self &&
    tail.nick &&
    nid &&
    ignores.isHidden(nid, {
      nick: tail.nick,
      userhost: tail.userhost ?? null,
      target: tail.target,
      text: tail.text ?? '',
      type: tail.type,
      isDm: !isChannelTarget(tail.target) && !tail.target.startsWith(':server:'),
    });
  if (!tailIgnored && tail?.id != null) bumpNewBelow();
}

// Keeps the row `anchorId` at its on-screen position across this tick's reflow.
// `useHeightFallback`: correct by the scrollHeight delta when the anchor cannot be measured
// afterwards. Safe for a pure prepend; a cap-evict also adds a row below, so it passes false.
async function pinAnchorRow(el: HTMLElement, anchorId: number, useHeightFallback: boolean) {
  const anchor = el.querySelector(`[data-msg-id="${anchorId}"]`) as HTMLElement | null;
  const anchorOldTop = anchor ? anchor.offsetTop : null;
  const oldScrollTop = el.scrollTop;
  const oldScrollHeight = el.scrollHeight;
  await nextTick();
  const anchorNew =
    anchorOldTop != null
      ? (el.querySelector(`[data-msg-id="${anchorId}"]`) as HTMLElement | null)
      : null;
  if (anchorNew) {
    // Only when the row moved: writing scrollTop back unchanged still stops a
    // smooth scroll or a touch fling.
    if (anchorNew.offsetTop !== anchorOldTop) {
      el.scrollTop = anchorNew.offsetTop - (anchorOldTop! - oldScrollTop);
    }
  } else if (useHeightFallback) {
    el.scrollTop = el.scrollHeight - oldScrollHeight + oldScrollTop;
  }
}

// A row grows when its link preview lands after it rendered, and `overflow-anchor: none` on the
// scroller means the browser does not compensate, above or below the viewport.
// The previewRevision watcher runs pre-flush, so pinAnchorRow measures before the re-render.
/**
 * @param afterGrowth true when the growth already happened (an image `load` event). Such a call
 *   can only follow the bottom: pinAnchorRow would measure the grown position and restore the
 *   same scrollTop.
 */
async function repinAfterPreviewGrowth(afterGrowth = false) {
  const el = scroller.value;
  if (!el) return;
  // The foot of a detached slice is not the live tail.
  const following = stickToBottom.value && !buffer.value?.detached;
  if (afterGrowth && !following) return;
  if (following) {
    await nextTick();
    scrollToBottom();
    return;
  }
  const anchorId = topVisibleMessageId(el);
  if (anchorId != null) await pinAnchorRow(el, anchorId, false);
}

/** The id of the message row at the top of the viewport, without forcing a layout per row. */
function topVisibleMessageId(el: HTMLElement): number | null {
  const box = el.getBoundingClientRect();
  const hit = document.elementFromPoint(box.left + box.width / 2, box.top + 2);
  // elementFromPoint is document-global: with the media viewer or a modal overlay open, the hit
  // is outside this scroller.
  if (!hit || !el.contains(hit)) return null;

  const idOf = (node: Element | null): number | null => {
    const raw = (node as HTMLElement | null)?.dataset?.msgId;
    const id = Number(raw);
    return raw != null && Number.isFinite(id) && id > 0 ? id : null;
  };

  // The row at the top edge is often not a message: dividers carry no `data-msg-id`, and a
  // consolidated block carries `data-cons-first-id`/`-last-id`. Walk forward to the next message.
  const direct = idOf(hit.closest('[data-msg-id]'));
  if (direct != null) return direct;

  // Sibling walk, not an offsetTop scan: `.message-list` is not positioned, so offsetTop and
  // scrollTop are in different coordinate spaces.
  let node: Element | null = hit.closest('.line, .notice');
  if (!node) {
    // The point landed between rows (compact mode's `.line` has a 10px top margin). Take the
    // first child at or below the viewport top, by client rects.
    for (const child of el.children) {
      if (child.getBoundingClientRect().bottom > box.top) {
        node = child;
        break;
      }
    }
  }
  while (node) {
    const found = idOf(node.matches('[data-msg-id]') ? node : node.querySelector('[data-msg-id]'));
    if (found != null) return found;
    node = node.nextElementSibling;
  }
  return null;
}

// Screens drawn above or below the reader before rows past them can be dropped.
// Screens, not rows: a hundred folded joins draw one line.
const ROOM_SCREENS = 2;

// The newest id drawn from the top of the list to ROOM_SCREENS below the screen: the
// store can drop every row after it. By id, not place: a line fetched after the
// fact is drawn by its time (#1290). Null when there is not that much below.
function newestNearReader(el: HTMLElement): number | null {
  const edge = el.getBoundingClientRect().bottom + el.clientHeight * ROOM_SCREENS;
  let node = el.lastElementChild;
  if (!node || node.getBoundingClientRect().top <= edge) return null;
  while (node && node.getBoundingClientRect().top > edge) node = node.previousElementSibling;
  let newest = 0;
  for (; node; node = node.previousElementSibling) {
    const { msgId, consLastId } = (node as HTMLElement).dataset;
    newest = Math.max(newest, Number(msgId ?? consLastId) || 0);
  }
  return newest || null;
}

// The oldest id drawn from ROOM_SCREENS above the screen down: the store can drop
// every row before it. A folded run goes or stays whole.
function oldestNearReader(el: HTMLElement): number | null {
  const edge = el.getBoundingClientRect().top - el.clientHeight * ROOM_SCREENS;
  let node = el.firstElementChild;
  if (!node || node.getBoundingClientRect().bottom >= edge) return null;
  while (node && node.getBoundingClientRect().bottom < edge) node = node.nextElementSibling;
  let oldest = Infinity;
  for (; node; node = node.nextElementSibling) {
    const { msgId, consFirstId } = (node as HTMLElement).dataset;
    oldest = Math.min(oldest, Number(msgId ?? consFirstId) || Infinity);
  }
  return Number.isFinite(oldest) ? oldest : null;
}

// After a newer page lands: drop rows far above the reader, then ask again if still
// at the foot, since a page that drew little leaves no scroll to trigger the pager.
async function settleNewerPage(el: HTMLElement) {
  const buf = buffer.value;
  if (!buf?.detached) return;
  const keepFrom = oldestNearReader(el);
  if (keepFrom != null) {
    const key = networks.activeKey;
    buffers.releaseOldest(buf.networkId, buf.target, keepFrom);
    // Two ticks: the rows watcher restores the scroll after the first.
    await nextTick();
    await nextTick();
    if (networks.activeKey !== key) return;
  }
  // Still at the foot: the page may be the last one, so follow the live tail.
  if (el.scrollHeight - el.scrollTop - el.clientHeight < 30) {
    stickToBottom.value = true;
    setStuckToBottom(true);
  }
  maybeRequestNewer();
}

// Cached until the next draw: a netsplit's worth of lines lands between two draws.
let nearReader: { oldest: number | null } | null = null;

// The store asks before the ring drops rows for a live line (lib/readerPlace).
// Rows well above the screen can go, for a reader at the live tail too: a cap by
// count alone keeps less than a screen where joins fold.
const dropReaderPlace = setReaderPlace((key) => {
  const el = scroller.value;
  if (!el || key !== networks.activeKey || !el.clientHeight) return 'fine';
  if (!nearReader) {
    nearReader = { oldest: oldestNearReader(el) };
    void nextTick(() => (nearReader = null));
  }
  const held = buffer.value?.messages ?? [];
  let keepFrom = nearReader.oldest ?? 0;
  if (stickToBottom.value) {
    // The line about to land counts too.
    const over = held.length + 1 - MAX_AT_TAIL;
    if (over > 0) keepFrom = Math.max(keepFrom, held[over].id ?? 0);
  }
  if (keepFrom > (held.find((m) => m.id != null)?.id ?? 0)) return keepFrom;
  if (stickToBottom.value) return 'hold';
  // Scrolled up, with their own place next to go.
  const room = el.clientHeight * ROOM_SCREENS;
  return el.scrollHeight - el.scrollTop - el.clientHeight > room ? 'away' : 'hold';
});
onBeforeUnmount(dropReaderPlace);

watch(previewRevision, () => void repinAfterPreviewGrowth());

const { previewBody } = usePreviewBody(() => scopeOf(buffer.value));

watch(
  [
    () => stored.value.length,
    () => stored.value[0]?.id,
    () => stored.value[stored.value.length - 1]?.id,
  ],
  async ([newLen, newFirstId, newLastId], [oldLen, oldFirstId, oldLastId]) => {
    const el = scroller.value;
    if (!el) return;
    const prevLen = oldLen || 0;
    const grew = newLen > prevLen;
    const firstChanged = prevLen > 0 && newFirstId !== oldFirstId;
    const lastChanged = prevLen > 0 && newLastId !== oldLastId;
    // A cap-evicting append shifts both ends but keeps the old tail; a re-snapshot
    // replaces it. Ephemeral rows have no id, so growth that is not a prepend, or a
    // tail change without shrinkage whose old tail was id-less, also counts as an append.
    const oldTailPresent = oldLastId != null && stored.value.some((m) => m.id === oldLastId);
    const appended =
      (lastChanged && oldTailPresent) ||
      (grew && !firstChanged) ||
      (lastChanged && oldLastId == null && newLen >= prevLen);
    // A newer page landed under a reader at the foot of a slice: unpin, or a link
    // preview landing in the page takes them past it. Not while the present is on
    // its way (returnToPresent): that they follow.
    if (appended && buffer.value?.detached && buffer.value.pendingHistoryToken == null) {
      stickToBottom.value = false;
      setStuckToBottom(false);
    }
    if (firstChanged && !lastChanged && grew && oldFirstId != null) {
      // In the traditional layout, the top visible row when there is one: an older
      // page can bring a nick that widens the nick column (#1405) and rewraps the
      // lines between the old first row and the reader's.
      const anchorId = (compactMode.value ? null : topVisibleMessageId(el)) ?? oldFirstId;
      const key = networks.activeKey;
      await pinAnchorRow(el, anchorId, true);
      // Measured after the pin. Past the ring, rows go from the far end (#1711). Not
      // for a page that only filled the view of a reader at the tail.
      const buf = buffer.value;
      if (buf && networks.activeKey === key && !stickToBottom.value) {
        const keepThrough = newestNearReader(el);
        if (keepThrough != null) buffers.releaseNewest(buf.networkId, buf.target, keepThrough);
      }
      // A shell's backlog lands as a prepend when its newest line is one the
      // shell already held.
      judgeUnread();
      ensureViewportFilled();
      // A newer page that left the list short of a screen gave way to this one (one
      // page is asked for at a time), and there is no scroll to ask for it again.
      if (buffer.value?.detached && el.scrollHeight <= el.clientHeight) maybeRequestNewer();
      return;
    }
    // Not firstChanged alone: a line fetched after the fact is drawn by its time
    // (#1290), and can stay first while the rows after it go.
    const dropped = firstChanged || newLen <= prevLen;
    // The store released rows far above the reader (settleNewerPage). The height
    // fallback covers a screen where every row is folded and none is an anchor.
    if (!!buffer.value?.detached && newLen < prevLen && !lastChanged && oldLastId != null) {
      await pinAnchorRow(el, topVisibleMessageId(el) ?? -1, true);
      return;
    }
    // Wholesale replace: both ends shifted and the previous tail is gone. Filling
    // from empty counts too (#355): firstChanged/lastChanged need prevLen > 0.
    const filledFromEmpty = prevLen === 0 && newLen > 0;
    const replaced = (firstChanged && lastChanged && !appended) || filledFromEmpty;
    const isDetached = !!buffer.value?.detached;
    // Cap-evict while scrolled up (#448): the append spliced rows off the front and
    // overflow-anchor is off, so re-pin. No height fallback: a row was added below too.
    // A detached pager page on a full ring is the same shape (#1666), whatever
    // stickToBottom says: the bottom of a slice is not the live tail.
    if (appended && dropped && (isDetached || !stickToBottom.value) && newFirstId != null) {
      // The top visible row, not the new front one: a widened nick column (#1405)
      // rewraps the lines between the two, and the front row often draws no row of
      // its own (a folded join, a hidden line).
      const top = topVisibleMessageId(el);
      // A folded run can put the top visible row among those evicted, so the anchor
      // has to be both kept and drawn.
      const held = (id: number | null | undefined): id is number =>
        id != null && stored.value.some((m) => m.id === id);
      const drawn = (id: number | null | undefined): id is number =>
        id != null && el.querySelector(`[data-msg-id="${id}"]`) != null;
      let anchorId = held(top) ? top : newFirstId;
      if (!drawn(anchorId)) {
        anchorId = stored.value.find((m) => drawn(m.id))?.id ?? anchorId;
      }
      await pinAnchorRow(el, anchorId, false);
      if (!isDetached) maybeBumpNewBelow();
      ensureViewportFilled();
      if (isDetached) void settleNewerPage(el);
      return;
    }
    // A nick wider than any drawn widens the nick column (#1405) and rewraps the
    // lines above the reader, so hold their top row. The modern layout has no such column.
    if (appended && !dropped && !replaced && !stickToBottom.value && !compactMode.value) {
      const anchorId = topVisibleMessageId(el);
      if (anchorId != null) await pinAnchorRow(el, anchorId, false);
      else await nextTick();
      if (!isDetached) maybeBumpNewBelow();
      ensureViewportFilled();
      if (isDetached) void settleNewerPage(el);
      return;
    }
    await nextTick();
    if (replaced) {
      if (isDetached) {
        // The slice a jump asked for; the unhydrated watcher judges its marker.
        awaitingSlice.value = false;
        // The pendingScrollId watcher centres the anchor row; do not snap to bottom.
        stickToBottom.value = false;
        setStuckToBottom(false);
        ensureViewportFilled();
        return;
      }
      stickToBottom.value = true;
      resetScrollState();
      scrollToBottom();
      // The reset took the button down; a marker not yet seen is still owed it.
      if (!unreadSeen) unreadJudged = false;
      judgeUnread();
      openAtUnread();
      ensureViewportFilled();
      return;
    }
    // Pager appends while detached are not live events: no scroll, no bump.
    if (appended && !isDetached) {
      if (stickToBottom.value) scrollToBottom();
      else maybeBumpNewBelow();
    }
    judgeUnread();
    ensureViewportFilled();
    if (appended && isDetached) void settleNewerPage(el);
  },
);

watch(
  () => !!buffer.value?.detached,
  (detached) => {
    // Going detached is a slice asked for (loadAround), which sets its
    // loading flag only after.
    awaitingSlice.value = detached && !!buffer.value?.unseeded;
  },
  { flush: 'sync' },
);

// Back on live with nothing new below: land on the live tail. A reader who paged
// down to the present already holds the tail (#1666), so the rows watcher sees no wholesale
// replace and Safari shows a blank pane. Two ticks, so that watcher has placed the scroll first.
watch(
  [() => !!buffer.value?.detached, () => stored.value[stored.value.length - 1]?.id],
  async ([detached, lastId], [wasDetached, oldLastId]) => {
    if (detached || !wasDetached) return;
    // Not for a reader who scrolled away meanwhile. Measured before the reply's
    // rows are drawn, at the pager's own reach.
    const el = scroller.value;
    const atEdge = !!el && el.scrollHeight - el.scrollTop - el.clientHeight <= 80;
    if (!stickToBottom.value && (lastId !== oldLastId || !atEdge)) return;
    stickToBottom.value = true;
    setStuckToBottom(true);
    await nextTick();
    await nextTick();
    scrollToBottom();
  },
);

// Covers the exits where the rows watcher does not judge the marker: an early
// return, or a backlog equal to the rows the shell held. Two ticks, so that
// watcher has placed the scroll first.
watch(unhydrated, async (now, was) => {
  if (now || !was) return;
  await nextTick();
  await nextTick();
  judgeUnread();
  openAtUnread();
});

// A row that fails grows by its caption, with no row added.
watch(
  () => pendingRows.value.length + pendingRows.value.filter((row) => row.notSent).length,
  async (now, was) => {
    if (now <= was || !stickToBottom.value) return;
    await nextTick();
    scrollToBottom();
  },
);

// immediate: on mobile the list is v-if'd out until a buffer is tapped, so
// activeKey is already set at mount. The first nextTick resolves after the
// initial render, so scroller.value is set when scrollToBottom runs.
watch(
  () => networks.activeKey,
  async () => {
    resetColumnFloors();
    hoverRowId.value = null;
    focusRowId.value = null;
    hoverAfterMove();
    stickToBottom.value = true;
    unreadSeen = false;
    unreadMovedAway = false;
    unreadJudged = false;
    awaitingSlice.value =
      !!buffer.value?.detached && !!buffer.value.unseeded && !!buffer.value.loadingHistory;
    unreadPutOff = unhydrated();
    resetScrollState();
    unreadJumpOpening = false;
    // Remounted on a buffer left scrolled back past the ring: the bottom of that
    // slice is nowhere in particular, so go to the present.
    const left = buffer.value;
    if (left?.pagedAway && left.networkId != null) {
      buffers.returnToPresent(left.networkId, left.target);
    }
    await nextTick();
    scrollToBottom();
    seedUnreadSeen();
    // Before the viewport is filled: a page on its way is a reason not to jump.
    openAtUnread();
    ensureViewportFilled();
  },
  { immediate: true },
);

// The layout toggle reflows every row, so scrollTop means nothing across it.
watch(compactMode, async () => {
  await nextTick();
  if (stickToBottom.value) scrollToBottom();
});

watch(scrollToBottomToken, async () => {
  lastHold++; // a jump still centring its line lets go of it
  await nextTick();
  stickToBottom.value = true;
  setStuckToBottom(true);
  scrollToBottom();
});

// Marks not-stuck first so a live message cannot pull the view back to the tail.
function scrollDividerIntoView() {
  const target = scroller.value?.querySelector('.unread-divider');
  if (!target) return;
  stickToBottom.value = false;
  setStuckToBottom(false);
  // Instant, not smooth: anything that holds the reader's place writes scrollTop,
  // which stops a glide short of the marker.
  target.scrollIntoView({ block: 'center', behavior: 'instant' });
  // The observer does not fire when the stand-in was already in view.
  seedUnreadSeen();
  const el = scroller.value;
  const key = networks.activeKey;
  const pending = props.pendingScrollId;
  if (!el) return;
  // Until they go somewhere else: another buffer, a message, the tail.
  holdCentred(
    el,
    () => networks.activeKey === key && props.pendingScrollId === pending && !stickToBottom.value,
    () => el.querySelector('.unread-divider') as HTMLElement | null,
  );
}

// chat.open_at_unread (#1692): a buffer opens at its unread marker, once a visit.
// Settled on the buffer, since the list remounts within a visit. A marker that
// turns up later in the visit is left to the button.
function openAtUnread(): void {
  const buf = buffer.value;
  if (!buf || buf.openedAtUnread || !settings.loaded) return;
  if (!isAttended() || unhydrated() || !buf.messages.length) return;
  // A stand-in marker is older than the rows held, so the jump fetches a slice,
  // which cannot happen while a page is loading.
  const standIn = unreadIsStandIn();
  if (standIn && buf.loadingHistory) return;
  buf.openedAtUnread = true;
  if (!settings.effective('chat.open_at_unread')) return;
  // Not a detached slice: that is a jump to somewhere else already.
  if (buf.detached || unreadSeen || !unreadDividerEl) return;
  // Not into lines they cleared, which a slice shows again.
  if (standIn && (buf.clearedBeforeId || 0) >= (unreadDrawnAfter.value ?? 0)) return;
  unreadJumpOpening = true;
  requestScrollToUnread();
}
watch(() => settings.loaded, openAtUnread);
watch(
  () => !!buffer.value?.loadingHistory,
  (loading) => {
    if (!loading && buffer.value && !buffer.value.openedAtUnread) void nextTick(openAtUnread);
  },
);

// When every loaded row is newer than the boundary, renderRows pins the divider
// to the top of the slice; scrolling there trips the history pager and stalls
// (#216). Fetch a slice centred on the boundary first, then centre the divider.
watch(scrollToUnreadToken, async () => {
  const opening = unreadJumpOpening;
  unreadJumpOpening = false;
  await nextTick();
  if (!scroller.value) return;
  const buf = buffer.value;
  const dividerAfterId = unreadDrawnAfter.value ?? (buf?.dividerAfterId || 0);
  const dividerPinnedToTop =
    dividerAfterId > 0 &&
    buf != null &&
    buf.networkId != null &&
    buf.oldestId != null &&
    buf.oldestId > dividerAfterId;
  if (!dividerPinnedToTop || buf.networkId == null || !buf.hasMoreOlder) {
    scrollDividerIntoView();
    return;
  }
  // Opening at the marker with an older page in flight: wait. It is asked
  // again when that page lands.
  if (opening && buf.loadingHistory) {
    buf.openedAtUnread = false;
    return;
  }
  stickToBottom.value = false;
  setStuckToBottom(false);
  const wantKey = networks.activeKey;
  const wantPending = props.pendingScrollId;
  // The marker's line may be gone to retention; `nearest` takes the oldest
  // unread line left.
  const token = buffers.loadAround(buf.networkId, buf.target, dividerAfterId, { nearest: true });
  // Offline: no slice will land, so centre the top-pinned divider.
  if (token == null) {
    scrollDividerIntoView();
    return;
  }
  // The token, not loadingHistory, which a page already in flight also clears.
  // A newer request replaces the token and owns the list.
  const stop = watch(
    () => buf.pendingHistoryToken,
    async (pending) => {
      if (pending === token) return;
      stop();
      if (pending != null) return;
      await nextTick();
      // Not after a buffer switch or a jump to a message while the slice was
      // in flight.
      if (networks.activeKey !== wantKey || props.pendingScrollId !== wantPending) return;
      scrollDividerIntoView();
    },
  );
});

// Anything that shrinks clientHeight (iOS keyboard, input growing, window
// resize) hides the tail without moving scrollTop. The snap is synchronous so
// onScroll sees the updated lastClientHeight and does not take the resulting
// scroll for the user's.
let scrollerObserver: ResizeObserver | null = null;
function onScrollerResize() {
  const el = scroller.value;
  if (!el) return;
  lastClientHeight = el.clientHeight;
  // A list shown after being hidden had no widths to measure until now.
  scheduleAfterDraw();
  if (!stickToBottom.value) return;
  el.scrollTop = el.scrollHeight;
}

// Mounted only while a buffer's messages are rendered, so the lifecycle says
// which buffer is on screen; activeKey alone is the last-opened buffer.
watch(
  () => networks.activeKey,
  (key) => setViewedBuffer(key),
  { immediate: true },
);

onMounted(() => {
  if (typeof ResizeObserver !== 'undefined' && scroller.value) {
    lastClientHeight = scroller.value.clientHeight;
    scrollerObserver = new ResizeObserver(onScrollerResize);
    scrollerObserver.observe(scroller.value);
  }
  if (typeof IntersectionObserver !== 'undefined' && scroller.value) {
    unreadObserver = new IntersectionObserver(
      (entries) => {
        // A visible→hidden pair can land in one batch when new messages push
        // the marker off the top; the last entry alone would drop the "seen"
        // half (#246).
        const entry = entries.find((e) => e.isIntersecting) ?? entries[entries.length - 1];
        if (entry) evaluateUnread(entry);
      },
      { root: scroller.value, threshold: 0 },
    );
    // The divider may have mounted before the observer existed.
    if (unreadDividerEl) unreadObserver.observe(unreadDividerEl);
  }
  nowTimer = setInterval(() => {
    now.value = Date.now();
  }, 60_000);
  armMidnight();
  document.addEventListener('copy', onDocumentCopy);
  stopAttention = onAttentionChange((attended) => {
    // A tab that slept through midnight wakes on the right day.
    if (attended) now.value = Date.now();
    if (attended) {
      void nextTick(() => {
        checkUnreadOnReturn();
        openAtUnread();
      });
    }
  });
});

let stopAttention: (() => void) | null = null;

onBeforeUnmount(() => {
  setViewedBuffer(null);
  stopAttention?.();
  document.removeEventListener('copy', onDocumentCopy);
  if (scrollerObserver) {
    scrollerObserver.disconnect();
    scrollerObserver = null;
  }
  if (unreadObserver) {
    unreadObserver.disconnect();
    unreadObserver = null;
  }
  if (midnightTimer) clearTimeout(midnightTimer);
  if (nowTimer) {
    clearInterval(nowTimer);
    nowTimer = null;
  }
});

// Less than a full viewport, to leave a row of overlap. Paging up unsticks, so
// a live message does not pull the view back to the bottom.
function scrollByPage(direction: number) {
  const el = scroller.value;
  if (!el) return;
  const delta = Math.max(el.clientHeight - 40, 80) * (direction < 0 ? -1 : 1);
  if (direction < 0) reachUp();
  el.scrollBy({ top: delta, behavior: 'smooth' });
}

defineExpose({ scrollByPage });

// Frames (~1s at 60fps) to wait for the target row to mount: on a cold deep
// link or a large slice it is not there on the first tick.
const SCROLL_RETRY_FRAMES = 60;

// How long to keep the jump target centred. Scroll anchoring is off in this
// pane, so images and wrapped text resolving above the target push it off
// screen.
const SCROLL_HOLD_MS = 1200;
const SCROLL_DRIFT_PX = 8;

// One at a time: the newest jump's, or two would pull the list between them.
let lastHold = 0;

function holdCentred(el: HTMLElement, still: () => boolean, find: () => HTMLElement | null): void {
  const hold = ++lastHold;
  const until = performance.now() + SCROLL_HOLD_MS;
  let released = false;
  // Stop when the user takes over. Keyboard and pointer count: PageUp/PageDown
  // scroll this list, and a scrollbar drag is a mousedown.
  const release = () => {
    released = true;
  };
  const RELEASE_ON = ['touchstart', 'wheel', 'pointerdown', 'keydown'] as const;
  for (const evt of RELEASE_ON) {
    (evt === 'keydown' ? window : el).addEventListener(evt, release, {
      passive: true,
      once: true,
    });
  }

  // Cached across frames: rows are keyed, so the node changes only when a
  // re-render replaces it.
  let node: HTMLElement | null = find();
  // The list's height when it last had no more room to centre in.
  let stuckAt = -1;
  const tick = () => {
    // The scroller can be unmounted mid-hold.
    if (released || hold !== lastHold || !still() || !el.isConnected) return finish();
    if (!node || !node.isConnected) node = find();
    if (node) {
      const rect = node.getBoundingClientRect();
      const box = el.getBoundingClientRect();
      const drift = rect.top + rect.height / 2 - (box.top + box.height / 2);
      if (Math.abs(drift) > SCROLL_DRIFT_PX) {
        // A target within half a viewport of either end cannot be centred
        // (scrollTop clamps), and pushing would force a layout pass every
        // frame. Retry when the list changes height: pages filling a short
        // slice come in above the target.
        if (el.scrollHeight !== stuckAt) {
          const before = el.scrollTop;
          node.scrollIntoView({ block: 'center', behavior: 'auto' });
          stuckAt = el.scrollTop === before ? el.scrollHeight : -1;
        }
      }
    }
    if (performance.now() < until) requestAnimationFrame(tick);
    else finish();
  };
  function finish(): void {
    for (const evt of RELEASE_ON) {
      (evt === 'keydown' ? window : el).removeEventListener(evt, release);
    }
  }
  requestAnimationFrame(tick);
}

watch(
  () => props.pendingScrollId,
  async (id) => {
    if (id == null) return;
    await nextTick();
    let attempts = 0;
    const tryScroll = () => {
      if (props.pendingScrollId !== id) return;
      const el = scroller.value;
      if (!el) return;
      const target = el.querySelector(`[data-msg-id="${id}"]`);
      if (!target) {
        // Folded into a summary: open it and look again once it has drawn.
        if (openFoldedRun(id)) {
          requestAnimationFrame(tryScroll);
          return;
        }
        if (attempts++ < SCROLL_RETRY_FRAMES) requestAnimationFrame(tryScroll);
        return;
      }
      stickToBottom.value = false;
      // 'auto': a smooth scroll over a slice this size races the layout
      // settling below.
      target.scrollIntoView({ block: 'center', behavior: 'auto' });
      target.classList.add('scroll-target');
      setTimeout(() => target.classList.remove('scroll-target'), 1500);
      holdCentred(
        el,
        () => props.pendingScrollId === id,
        () => el.querySelector(`[data-msg-id="${id}"]`) as HTMLElement | null,
      );
    };
    tryScroll();
  },
);
</script>

<style scoped>
/* time | nick | body. Each .line is a grid of its own with the same two floors
   under its first columns, so the columns line up across rows. Gaps are
   per-cell padding (column-gap is 0), leaving room for a separator. */
.message-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  /* Scroll anchoring off: when older history prepends, the browser picks
     unstable anchors near the top, scrollTop lands near zero and the history
     request re-triggers. The prepend watcher preserves position itself. */
  overflow-anchor: none;
  /* The side margin is each row's padding, so a row's hover and highlight
     backgrounds paint edge to edge. */
  padding: var(--space-2) 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  grid-auto-rows: min-content;
  align-content: start;
  column-gap: 0;
  row-gap: 0;
  line-height: 1.55;
}

.line {
  display: grid;
  grid-column: 1 / -1;
  /* The nick column fits the widest nick drawn (#1405). --nick-col-floor and
     --time-col-floor (measureColumns) grow and never shrink, so lines are not
     rewrapped as nicks come and go; --nick-col-min is the reader's floor.
     Not subgrid: Safari lays every subgrid row out again for each row added
     (#1639). */
  grid-template-columns:
    minmax(var(--time-col-floor, 0px), max-content)
    minmax(max(var(--nick-col-floor, 0px), var(--nick-col-min, 0px)), max-content)
    minmax(0, 1fr);
  align-items: baseline;
  position: relative;
  padding-inline: var(--space-6);
}
/* No striping in compact mode: groups already separate by the head/gap
   rhythm. */
.message-list:not(.compact) .line.alt {
  background: var(--alt-bg);
  color: var(--alt-fg);
}
.line:hover {
  background: var(--bg-soft);
}
/* Held in the network's send queue, not sent yet (#1326). */
.line.pending {
  opacity: 0.5;
}
/* Under a line the server would not take. */
.not-sent {
  display: block;
  color: var(--bad);
}
.not-sent-act {
  background: none;
  border: none;
  color: var(--fg-muted);
  font: inherit;
  text-decoration: underline;
  cursor: pointer;
  padding: 0;
  margin-left: 1ch;
}
.not-sent-act:hover {
  color: var(--accent);
}
/* The row whose tap-opened action menu is open. Authored without `:hover` so
   it survives the build's hover gating (#115) and shows on touch (#392). */
.line.selected {
  background: var(--bg-soft);
}
/* `.line.alt` outweighs `.line:hover` / `.line.selected`, so the background is
   restated. --alt-fg stays. */
.message-list:not(.compact) .line.alt:hover,
.message-list:not(.compact) .line.alt.selected {
  background: var(--bg-soft);
}

/* Hover action bar (#117). Only the row in use has one (hoverRowId), so
   nothing here hides or reveals it. */
.row-actions {
  position: absolute;
  /* Above the row, its bottom edge overlapping the top of the line. */
  top: var(--space-2);
  right: var(--space-3);
  transform: translateY(-100%);
  display: flex;
  align-items: center;
  gap: var(--space-1);
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  box-shadow: var(--shadow-popover);
  padding: var(--space-1);
  z-index: var(--z-base);
}
.row-action {
  background: none;
  border: none;
  color: var(--fg-muted);
  cursor: pointer;
  width: 26px;
  height: 26px;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border-radius: var(--radius-sm);
}
.row-action:hover {
  color: var(--fg);
}
.row-action.active {
  color: var(--accent);
}

/* No --embed-bg override here: a link-preview card in a highlighted row keeps
   the neutral panel. */
/* --highlight-bg (look.color.message.highlight_bg) is unset by default, which
   leaves the two built-in tints. Set, it is the row's background, alternating
   row or not. */
.line.highlight {
  background: var(--highlight-bg, color-mix(in srgb, var(--warn) 12%, transparent));
}
.message-list:not(.compact) .line.highlight.alt {
  background: var(--highlight-bg, color-mix(in srgb, var(--warn) 18%, transparent));
}
/* look.color.message.highlight_fg, unset by default. This rule outranks the
   one for an action's or a notice's text, so with no colour set it hands back
   --event before the row's. */
.line.highlight > .body:not(.meta-body):not(.own) {
  color: var(--highlight-fg, var(--event, inherit));
}
.line.scroll-target {
  animation: scroll-target-pulse 1.5s ease-out;
}
@keyframes scroll-target-pulse {
  0% {
    background: color-mix(in srgb, var(--accent) 30%, transparent);
  }
  100% {
    background: transparent;
  }
}

.time {
  color: var(--time-fg);
  padding-right: 1ch;
}

.prefix {
  justify-self: end;
  white-space: nowrap;
  padding-right: 1ch;
}
.prefix.italic {
  font-style: italic;
}
/* look.message.traditional.nick_column_max: a longer nick is cut one character
   short and a `+` takes the last, so a cut cell is exactly the maximum wide.
   markClippedNicks marks the cut cells. */
.prefix-more {
  display: none;
}
.message-list.nick-max:not(.compact) .line > .prefix {
  display: flex;
  align-items: baseline;
}
.message-list.nick-max:not(.compact) .line > .prefix > .prefix-text {
  min-width: 0;
  max-width: var(--nick-col-max, none);
  overflow: hidden;
}
.message-list.nick-max:not(.compact) .line > .prefix[data-clipped] > .prefix-text {
  max-width: calc(var(--nick-col-max) - 1ch);
}
.message-list.nick-max:not(.compact) .line > .prefix[data-clipped] > .prefix-more {
  display: block;
  width: 1ch;
  color: var(--fg-muted);
  /* Not part of the nick: copying the cell copies the name alone. */
  -webkit-user-select: none;
  user-select: none;
}
/* look.color.event.* are empty by default, which leaves --event invalid, so
   each `var(--event, …)` below takes its built-in fallback. Set on the row,
   read by the marker and body inside it. */
.line.type-join {
  --event: var(--event-join);
}
.line.type-part,
.line.type-quit {
  --event: var(--event-part);
}
.line.type-kick {
  --event: var(--event-kick);
}
.line.type-nick {
  --event: var(--event-nick);
}
.line.type-mode {
  --event: var(--event-mode);
}
.line.type-topic {
  --event: var(--event-topic);
}
.line.type-motd,
.line.type-away,
.line.type-back,
.line.type-ctcp,
.line.type-cons {
  --event: var(--event-other);
}
.line.type-action {
  --event: var(--event-action);
}
.line.type-notice {
  --event: var(--event-notice);
}
.line.type-error {
  --event: var(--event-error);
}
.line.type-system {
  --event: var(--event-system);
}
/* `:not(.own)` leaves own lines to look.color.message.self_fg, whose rule is
   less specific than this one. */
.line.type-action > .body:not(.own),
.line.type-notice > .body:not(.own) {
  color: var(--event, inherit);
}
.prefix.action-marker {
  color: var(--event, var(--fg-muted));
}
.prefix.p-join {
  color: var(--event, var(--good));
}
.prefix.p-part,
.prefix.p-quit {
  color: var(--event, var(--fg-muted));
}
.prefix.p-kick,
.prefix.p-error {
  color: var(--event, var(--bad));
}
/* FiSH encryption status tag. */
.prefix.p-e2e {
  color: var(--good);
}
.prefix.p-e2e.e2e-warn {
  color: var(--bad);
}
.prefix.p-nick,
.prefix.p-mode,
.prefix.p-topic,
.prefix.p-motd,
.prefix.p-away,
.prefix.p-back,
.prefix.p-ctcp,
.prefix.p-cons {
  color: var(--event, var(--fg-muted));
}
/* A warn-level CTCP line is a failed send. */
.prefix.p-ctcp.ctcp-warn {
  color: var(--bad);
}
/* System lines (#355) are full-strength foreground. A network-tied one
   overrides this inline with its network colour (prefixStyle). */
.prefix.p-system {
  color: var(--event, var(--fg));
}

.body {
  position: relative;
  min-width: 0;
  white-space: pre-wrap;
  word-break: break-word;
  padding-left: 1ch;
}
.relay-via,
.status-to {
  color: var(--fg-muted);
  margin-right: 1ch;
  white-space: nowrap;
}
/* A bridge's source can be any length, so it shrinks before the nick does.
   Its floor is set per label in the template (relaySourceFloor): a fixed floor here would
   pad a label shorter than it. */
.message-list.compact .line > .head .relay-source {
  color: var(--fg-muted);
  flex-shrink: 2;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* Drawn from .body so the separator spans wrapped lines, not just the nick's line box. */
.body::before {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  width: 1px;
  background: var(--border);
}
/* A body that is only attachments has no line box, so `baseline` aligns the nick to whatever
   baseline the attachment exposes. Other rows need `baseline` (spoiler box, emoji glyph).
   `:has()` because the marker is set by MessageBody, inside `.body`, which cannot reach the row.
   A position selector would not do: plain text renders as text nodes, so `.attachments` is
   `:first-child` either way. */
.line:has(> .body > .attachments.body-only) {
  align-items: start;
}
/* The matching no-top-margin rule lives in MessageAttachments.vue: this component's scope id
   never reaches `.attachments`, since MessageBody is a multi-root fragment. The rule above
   works because the scoped-style plugin does not rewrite inside `:has()`. */
.body.meta-body {
  color: var(--event, var(--fg-muted));
  font-style: italic;
}
.body .deleted {
  color: var(--fg-muted);
  font-style: italic;
}
/* What a deleted line said, opened by the reader (#1593). */
.body .deleted-words {
  display: block;
  color: var(--fg-muted);
}
/* Dimmed explicitly: a message body, unlike a run's summary, is not dim already. */
.body .deleted + .cons-toggle {
  color: var(--fg-muted);
}
.body .deleted + .cons-toggle:hover {
  color: var(--accent);
}
/* Own messages (#1268). Explicit mIRC colours, nicks and links keep theirs. */
.body.own {
  color: var(--self-fg, inherit);
}
.body.italic {
  font-style: italic;
}
/* .msg-link styling lives in src/assets/main.css (shared with the topic bar). */

/* Scoped to :not(.compact): a bare `.time { display: none }` would hide the time inside
   compact's head. */
@media (max-width: 768px) {
  /* Not reached: at this width the list is always compact (useViewport's isMobile is this
     same query). */
  .message-list:not(.compact) .line {
    grid-template-columns: minmax(min(var(--nick-col-floor, 0px), 40%), max-content) minmax(0, 1fr);
  }
  .message-list:not(.compact) .line,
  .message-list:not(.compact) > .notice {
    padding-inline: var(--space-4);
  }
  .message-list:not(.compact) .time {
    display: none;
  }
  .message-list:not(.compact) .prefix {
    padding-right: 0.5ch;
  }
  .message-list:not(.compact) .body {
    padding-left: 0.5ch;
  }
}

/* Compact layout (look.message.layout = modern, or any layout on mobile): messages get a
   head line (nick, time) above the body. */
.message-list.compact {
  grid-template-columns: minmax(0, 1fr);
  /* useTheme writes the --modern-* variables from look.message.modern.* (#1186). */
  line-height: var(--modern-line-height);
}
.message-list.compact .line {
  /* The body row is [prefix? body time] under the head. An absent head or prefix collapses
     its track to 0. */
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  grid-template-areas:
    'head   head head'
    'prefix body time';
  align-items: baseline;
  column-gap: 0.75ch;
  row-gap: 0;
  padding: var(--space-1) var(--space-4);
  /* Margin, not padding, so adjacent hover backgrounds do not touch across the gap. */
  margin-top: var(--modern-group-gap);
}
.message-list.compact .line.cont-author {
  margin-top: 0;
}
.message-list.compact > .notice {
  margin-top: var(--modern-group-gap);
  padding-inline: var(--space-4);
}
.message-list.compact .line > .head {
  grid-area: head;
  display: flex;
  align-items: baseline;
  gap: 0.75ch;
}
/* Undoes the standard prefix rules the 3-column grid relies on. */
.message-list.compact .line > .head .prefix {
  justify-self: auto;
  padding-right: 0;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.message-list.compact .line > .head .time {
  flex-shrink: 0;
  padding-right: 0;
}
.message-list.compact .line > .prefix {
  grid-area: prefix;
  justify-self: start;
  padding-right: 0;
}
.message-list.compact .line > .body {
  grid-area: body;
  padding-left: 0;
}
/* A message row has no line-level prefix, so the column gap would indent its body. It spans
   both tracks and indents by the setting (#1186). */
.message-list.compact .line > .head ~ .body,
.message-list.compact .line.cont-author > .body {
  grid-column: 1 / 3;
  padding-left: var(--modern-indent);
}
.message-list.compact .line > .time {
  /* The time track is unused: an event row's time trails its text (.time.trailing) and a
     head's follows the nick. */
  display: none;
}
.message-list.compact .time.trailing {
  color: var(--time-fg);
  padding-left: 0.75ch;
  white-space: nowrap;
}
.message-list.compact .line > .body::before {
  display: none;
}
/* Avatars (#607): a gutter on every compact row, so bodies share one edge. The tile is
   absolute so the row's grid is untouched. The gutter's hairline is painted on the scroller
   (background-attachment: local) so it runs through the row gaps. */
.message-list.compact.avatars {
  /* Capped at two lines so a tight line height (#1186) shrinks the tile; `lh` is the list's
     own line height. */
  --avatar-size: min(2.7em, 2lh);
  /* Matches the list's left padding, centring the tile in its panel. */
  --avatar-gutter: calc(var(--avatar-size) + var(--space-4));
  background-image: linear-gradient(var(--border), var(--border));
  background-size: 1px 100%;
  background-repeat: repeat-y;
  /* Snapped to the pixel grid: an em-sized offset lands between device pixels, where a 1px
     line paints as two paler half-lines. */
  background-position: round(calc(var(--space-4) + var(--avatar-gutter)), 1px) 0;
  background-attachment: local;
}
.message-list.compact.avatars .line {
  position: relative;
  padding-left: calc(var(--space-4) + var(--avatar-gutter) + var(--space-5));
}
/* The hairline again on the row: a hovered, selected or highlighted row paints over the
   scroller's copy. */
.message-list.compact.avatars .line::before {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: round(calc(var(--space-4) + var(--avatar-gutter)), 1px);
  width: 1px;
  background: var(--border);
  pointer-events: none;
}
/* Centred on the run's first two lines (head and first body line), each one `lh`. */
.message-list.compact.avatars .line > .avatar {
  position: absolute;
  left: var(--space-4);
  top: calc(var(--space-1) + (2lh - var(--avatar-size)) / 2);
}
/* With the body flush under the nick, weight tells the head line from the text. */
.message-list.compact.avatars .line > .head .prefix {
  font-weight: 600;
}
/* The gutter is the indent here; the indent setting does not apply. */
.message-list.compact.avatars .line > .head ~ .body,
.message-list.compact.avatars .line.cont-author > .body {
  padding-left: 0;
}
@media (max-width: 768px) {
  .message-list.compact.avatars {
    --avatar-size: min(2.25em, 2lh);
  }
}

.notice {
  grid-column: 1 / -1;
  text-align: center;
  color: var(--fg-muted);
  font-style: italic;
  padding: var(--space-3) 0;
  margin: 0;
}
/* The rows' side padding; outranks each divider's own padding shorthand. */
.message-list > .notice {
  padding-inline: var(--space-6);
}

.unread-divider {
  color: var(--unread-marker);
  font-style: normal;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  padding: var(--space-2) 0;
  display: flex;
  align-items: center;
  gap: var(--space-4);
}
.unread-divider::before,
.unread-divider::after {
  content: '';
  flex: 1;
  min-width: var(--space-7);
  border-top: 1px dashed var(--unread-marker);
  opacity: 0.6;
}

.presence-divider,
.date-divider,
.cleared-divider {
  color: var(--date-marker);
  font-style: normal;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  padding: var(--space-2) 0;
  display: flex;
  align-items: center;
  gap: var(--space-4);
}
.presence-divider::before,
.presence-divider::after,
.date-divider::before,
.date-divider::after,
.cleared-divider::before,
.cleared-divider::after {
  content: '';
  flex: 1;
  min-width: var(--space-7);
  border-top: 1px dashed var(--date-marker);
  opacity: 0.6;
}

/* Wraps between the two rules: an /away reason is unbounded. `anywhere` breaks mid-word
   only for an unbreakable token. */
.notice-label {
  flex: 0 1 auto;
  min-width: 0;
  text-align: center;
  overflow-wrap: anywhere;
}

/* The disclosure on a consolidated summary (#1430). */
.cons-toggle {
  background: none;
  border: none;
  color: inherit;
  font: inherit;
  cursor: pointer;
  /* Finger-sized target. The negative margin gives the padding back, so layout is that of
     the bare icon, 0.5ch after the text. */
  padding: 0.4em;
  margin: -0.4em;
  margin-left: calc(0.5ch - 0.4em);
  /* Left inline so .lucide's vertical-align centres the icon. */
}
.cons-toggle:hover {
  color: var(--accent);
}

.cleared-undo {
  background: none;
  border: none;
  color: var(--fg-muted);
  font: inherit;
  letter-spacing: inherit;
  text-transform: inherit;
  text-decoration: underline;
  cursor: pointer;
  padding: 0;
}
.cleared-undo:hover {
  color: var(--accent);
}
</style>
