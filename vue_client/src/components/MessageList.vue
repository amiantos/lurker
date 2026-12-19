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
    <!-- No "loading older…" notice. It would appear/disappear above the
         user's view during a history fetch, shifting scrollTop and either
         throwing off the prepend anchor math or (with browser anchoring)
         leaving scrollTop near the top so maybeRequestHistory cascades. -->
    <!-- "no older", not "start of history": with retention the oldest stored
         line is usually not the first line ever said, and claiming it is
         would be a lie the server can't even detect (lurker-dev/RETENTION_PLAN.md). -->
    <div v-if="!buffer?.hasMoreOlder && messages.length" class="notice">— no older messages —</div>
    <!-- Exactly one of these renders when there are no message rows, so the
         pane is never silently blank: a fetch in flight (or pending — an
         unhydrated shell awaiting the reconciler) says so, a hydrated-but-
         empty buffer says so, and the degenerate every-row-filtered-out case
         (e.g. an inconsistent /clear marker) gets a fallback instead of an
         empty scroller that looks broken. -->
    <p v-if="initialLoading" class="notice empty">Loading messages…</p>
    <p v-else-if="!messages.length" class="notice empty">No messages yet.</p>
    <p v-else-if="!renderRows.length" class="notice empty">No messages to show.</p>
    <!-- A message row is a MessageRow, with a render of its own (#1639), and
         nothing inside one may name `entry`: see that component.
         ⚠ No comment between the branches of the chain below. Vue's dev build
         keeps it, wraps the branch after it in a fragment it will not
         optimise, and every row then draws again whenever the list does. -->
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
        <span class="time">{{ entry.continuationTime ? '' : time(entry.time) }}</span>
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
          ><!-- Compact: the time follows the text, as on every compact row. --><span
            v-if="compactMode && !entry.continuationTime"
            class="time trailing"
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
            <!-- The author's avatar (#607), in the gutter every row reserves
               while avatars are on; only the run's first row draws one. A
               notice's or the server's is a placeholder (a megaphone, a
               server) with no menu: see NickAvatar. -->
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
            <!-- Compact-mode headed rows (`headed`): who spoke and a timestamp
             on a head line above the body. The head is omitted entirely on
             author continuations so a run of same-author lines reads as one
             block under one time; continuation rows show no time. A nick's
             head is the NickRef; every other head is a caption printed as
             the standard layout prints its prefix (#1180) — a notice's
             `-nick-`, IRC's own mark for it and the one thing separating
             "NickServ said this" from "NickServ noticed this"; the network's
             name over its own text, as the apps caption it. Plain text, no
             glyph, no menu: a notice's "nick" is often not a person at all
             (the server's hostname, Lurker's own `lurker` and `DCC` status
             lines), and a display-name or avatar lookup on one would dress a
             status line as whoever holds that nick. -->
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
              <!-- Where the relayed speaker is from, beside the name it qualifies
                 (as the iOS app places it), muted and unbracketed; the bot
                 itself is the tooltip. -->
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
              ><!-- The cell's text in a box of its own, so a maximum nick column
                 (#1405) can cut it short. The `+` after it is the mark that
                 says so: a character of its own, shown on the cells that
                 were cut, in the last of the characters they are allowed. --><span
                class="prefix-text"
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
          <!-- One body for both layouts: the per-type chain below is the only
             copy, so a compact head sits over exactly what the standard
             prefix sits beside. -->
          <span class="body" :class="bodyClass(row.m)">
            <!-- IRCv3 reply (#993): the line this one answers, as the body's first
                 line — part of the message, so it doesn't break the author's run. -->
            <ReplyQuote
              v-if="row.m?.replyTo && !row.replyContinued"
              :parent="row.replyParent ?? null"
              :network-id="buffer?.networkId ?? null"
              @jump="onReplyContextClick"
            />
            <!-- A line sent to a rank of the channel alone (STATUSMSG, #1408). On
                 every line of a run: each says who could read it. -->
            <span
              v-if="row.m?.statusmsg"
              class="status-to"
              :title="statusAudience(row.m.statusmsg, memberPrefix)"
              >{{ row.m.statusmsg }}{{ row.m.target }}</span
            >
            <!-- Sent to the user alone and shown in this channel
                 (+channel-context, #1614). -->
            <span
              v-if="row.m?.private"
              class="status-to"
              title="Sent to you privately. Nobody else in the channel saw it."
              >(only visible to you)</span
            >
            <!-- FiSH (#1607): a line in the clear where there is a key, and one
                 that could not be read with it. -->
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
            <!-- `+draft/mentions`: someone the line pings whose name is not in
                 it — a reply's author, a group. -->
            <span
              v-for="name in unspokenMentions(row.m)"
              :key="name"
              class="mention-tag"
              :title="name + ' was mentioned'"
              >{{ name }}</span
            >
            <!-- A relayed /me (#1684): its speaker, then where they are from —
               `alice [Web] waves`. The name is no channel member's, so it is
               drawn here, plain and with the relay's own menu, and kept out
               of the body's nick pass. --><template v-if="relayedAction(row.m)"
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
            ><!-- ⚠⚠ FIRST in the chain, and RenderSegments is now the `v-else-if` behind it.
                 MessageBody is a strictly narrower case (message|action, previews live, text
                 that could hold a link) than `hasInlineText`, so the order is what makes the
                 two mutually exclusive — reversed, every previewable message would render its
                 body twice. It has to be a branch of THIS chain rather than a sibling: see the
                 note where MessageAttachments used to sit, a few branches down.
                 The one thing ahead of it: a deleted line's placeholder (#1013), which is
                 the whole body of a line that has no words left to preview. --><template
              v-if="row.m?.redaction"
              ><span class="deleted">{{
                redactionLabel(row.m.redaction, row.m.relayBot ?? row.m.nick)
              }}</span
              ><!-- What it said (#1593), for the reader who asks: the chevron the
                 consolidated runs use. Only where the words were kept. --><button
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
            <!-- Compact: an unheaded row keeps its time by its text, where a head keeps
                 it by the caption — nothing sits at the right edge. After the chain's last
                 branch (see the note below), so it starts a chain of its own. --><span
              v-if="compactMode && !compactHead(row.m) && !row.continuationTime"
              class="time trailing"
              :title="timeTitle(row.m)"
              >{{ time(row.m?.time) }}</span
            >
            <!-- ⚠ Attachments used to be mounted HERE, outside the chain, and the reason is
                 worth keeping: a `v-if` sitting between RenderSegments and the first
                 `v-else-if` re-parents the ENTIRE event chain (join/part/quit/kick/…) onto
                 that element's condition instead of `hasInlineText`. The output stayed
                 identical only because message|action is a subset of what hasInlineText
                 covers, so any later edit to the condition — gating on a setting, adding
                 `notice`, extracting a component — would have silently deleted or doubled
                 every event row from an edit site giving no hint the two were connected.
                 They now render inside MessageBody, which IS the chain's first branch, so the
                 hazard is gone rather than avoided. -->
            <!-- After the chain's LAST branch, so it starts a chain of its own and
                 re-parents nothing (see the note above). A deleted line's
                 reactions came down with it (#1013). --><ReactionRow
              v-if="row.m && reactable(row.m) && !row.m.redaction"
              :message="row.m"
              :interactive="row.m.type !== 'notice' && !row.m.e2e"
              @measured="repinAfterPreviewGrowth(true)"
            /><!-- A deleted line's words, opened (#1593). Last in the body, under
                 everything that sits beside the placeholder (the compact
                 time), and a chain of its own. --><span
              v-if="row.m?.revealedText != null"
              class="deleted-words"
              ><RenderSegments
                :segments="revealedSegments(row.m)"
                :self-color="selfColor"
                :network-id="buffer?.networkId ?? null"
            /></span>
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
import { useNetworksStore, type AwayState } from '../stores/networks.js';
import {
  ignoresClear,
  MAX_PER_BUFFER,
  useBuffersStore,
  type BufferMember,
} from '../stores/buffers.js';
import { useSettingsStore } from '../stores/settings.js';
import { useIgnoresStore } from '../stores/ignores.js';
import { useReplyQuote } from '../composables/useReplyQuote.js';
import { useRedactionsStore } from '../stores/redactions.js';
import { redactionLabel } from '../../../shared/redaction.js';
import type { Redaction } from '../../../shared/redaction.js';
import { useHighlightRulesStore } from '../stores/highlightRules.js';
import { useRelayBotsStore } from '../stores/relayBots.js';
import { socketSend } from '../composables/useSocket.js';
import { useNickColors } from '../composables/useNickColors.js';
import { useViewport } from '../composables/useViewport.js';
import {
  setStuckToBottom,
  bumpNewBelow,
  requestScrollToUnread,
  resetScrollState,
  setUnreadAnchor,
  useScrollState,
} from '../composables/useScrollState.js';
import type { RenderSegment } from '../utils/nickColor.js';
import ReplyQuote from './ReplyQuote.vue';
import { ROWS_IN_USE } from './MessageRow.vue';
import { parseUserHost } from '../utils/userhost.js';
import { prefixOf, statusAudience } from '../utils/memberPrefix.js';
import { formatTimestamp, formatDuration, formatDate, formatDayLabel } from '../utils/timestamp.js';
import { is12Hour, theirTimeTitle } from '../utils/timeZone.js';
import { userDateTime } from '../utils/userClock.js';
import { consolidateRows, limitPhrase, modePhrase } from '../utils/consolidate.js';
import { historyCountBy } from '../lib/historyPaging.js';
import type { ConsolidationGroup, NickEntry, RenameEntry } from '../../../shared/consolidate.js';
import { collapseDisplay, headedType } from '../utils/collapseDisplay.js';
import { asEventMode, eventModeKey, isNoiseType } from '../../../shared/eventFilter.js';
import { smartHidesMode } from '../../../shared/modes.js';
import { describeMode } from '../../../shared/modeNarration.js';
import type { ModeChange } from '../../../shared/modes.js';
import NickRef from './NickRef.vue';
import NickAvatar from './NickAvatar.vue';
import LinkedText from './LinkedText.vue';
import RenderSegments from './RenderSegments.vue';
import MessageRow from './MessageRow.vue';
import MessageBody from './MessageBody.vue';
import { previewRevision } from '../composables/useLinkPreview.js';
import { usePreviewBody } from '../composables/usePreviewBody.js';
import IgnoreModal from './IgnoreModal.vue';
import {
  useMessageActions,
  privateTarget,
  replyable,
  replyTagsGoOut,
} from '../composables/useMessageActions.js';
import type {
  MessageContext,
  MessageAction,
  MessageActionKey,
} from '../composables/useMessageActions.js';
import { useMemberActions } from '../composables/useMemberActions.js';
import type { MemberContext, MemberLike } from '../composables/useMemberActions.js';
import { useContextMenu, type ContextMenuItem } from '../composables/useContextMenu.js';
import { useWhoisStore } from '../stores/whois.js';
import {
  addressNick,
  cancelComposerReply,
  quoteInComposer,
  focusComposer,
} from '../composables/useComposerOverlay.js';
import { setViewedBuffer } from '../composables/useViewedBuffer.js';
import { isAttended, onAttentionChange } from '../composables/useAttention.js';
import { isChannelTarget, dccChatPeer } from '../../../shared/channels.js';
import { folderFor, sameName } from '../utils/foldName.js';
import ReactionRow from './ReactionRow.vue';
import type { ReplyContext, ReplyParent } from '../../../shared/replies.js';
import { useRepliesStore } from '../stores/replies.js';
import { emitJumpIntent } from '../composables/useJumpIntent.js';
import { setUnreadDividerShown } from '../lib/unreadDivider.js';
import { setReaderPlace } from '../lib/readerPlace.js';
import { expandedRuns, runKeys } from '../composables/expandedRuns.js';
import { orderByTime } from '../lib/messageOrder.js';
import { logLine, rowsInSelection, trimBlankEdges, type LogContext } from '../lib/copyLog.js';
import { eventMark } from '../../../shared/logLine.js';
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  IdCardIcon,
  MessageSquareReplyIcon,
  SatelliteDishIcon,
} from '@lucide/vue';

// Extended BufferMessage fields accessed in the template and script
// (beyond the core BufferMessage definition which uses [key: string]: unknown).
interface ChatMessage {
  id?: number | null;
  networkId: number;
  target: string;
  type: string;
  nick?: string;
  text?: string;
  time?: string;
  self?: boolean;
  // Our own message, held in the send queue and not yet sent (#1326).
  pending?: boolean;
  alt?: boolean;
  matched?: unknown;
  // `+draft/mentions` (shared/mentions.ts): who the sender said the line is
  // for (present even when empty), and whether the server read that as us.
  mentions?: string[];
  mentioned?: boolean;
  newNick?: string;
  kicked?: string;
  invited?: string;
  userhost?: string;
  // chghost (#591): the mask AFTER the change. `userhost` holds the old one,
  // so a line can show both.
  newIdent?: string;
  newHost?: string;
  // extended-join (#508): the joining user's services account, when the
  // network supports the cap and they're identified.
  account?: string | null;
  // System-buffer lines (#355): the network this line is about, when any. The
  // prefix column resolves the network's current name from it.
  originNetworkId?: number | null;
  // A line RPE2E decrypted, before it was removed in 2.9.0. Still on old rows:
  // its msgid is the ciphertext's, so it takes no reply or reaction.
  e2e?: boolean;
  // Severity for `type: 'e2e'` status lines (FiSH now): drives the tag color.
  level?: 'info' | 'warn';
  // Relay-bot re-attribution (#277). When set, this row was authored by a nick
  // the user marked as a relay bot: `nick`/`text` have been swapped to the
  // embedded speaker, `relayBot` holds the bot's real nick (the actual IRC
  // entity), and `relaySource` is the source label when the line has one. A
  // row is relayed when `relayBot` is set, source or no source.
  // These exist only on the per-render display clone, never on the stored row.
  relayBot?: string;
  relaySource?: string | null;
  // Sent to a rank of the channel alone (`@#chan`, STATUSMSG): the rank's
  // symbol. The line's target is the channel itself (#1408).
  statusmsg?: string;
  // Sent to the user alone and shown in a channel (+channel-context, #1614).
  private?: boolean;
  // FiSH (#1607): read with the buffer's key; in the clear where there is a
  // key; encrypted and unreadable (cut short).
  fish?: boolean;
  fishPlain?: boolean;
  fishFailed?: boolean;
  // MODE rows: the message's change list, each entry carrying the class the
  // server stamped on it (`prefix` / `list` / `chan`). The browser never sees
  // ISUPPORT, so `kind` is the only way to tell op churn from a ban — see
  // shared/modes.ts and docs/CLIENT_PROTOCOL.md §7.4.
  modes?: ModeChange[];
  // IRCv3 reply (#993): the line this one answers, as the server resolved it by
  // msgid within the buffer — see shared/replies.ts.
  replyTo?: ReplyContext;
  // The line was deleted (#1013): the server blanked its text and this says
  // who and when. On rows read back; a live deletion rides the redactions
  // store, which renderRows asks.
  redaction?: Redaction;
  // A deleted line's words, while the reader has it open (#1593): on the
  // display clone only. Never in `text`, which previews, attachments and the
  // copied log read.
  revealedText?: string;
  // A reply's text before its address came off for display: on the display
  // clone only, for the copied log (#608, lib/copyLog).
  addressedText?: string;
  msgid?: string;
  [key: string]: unknown;
}

// A row emitted by renderRows — either a real message row, a consolidation
// summary, or a divider marker.
interface RenderRow {
  // Message row
  m?: ChatMessage;
  // A reply's answered line as its reply line shows it (#993): null for
  // "unavailable". Decided once per row in renderRows — it runs the ignore
  // matcher — rather than per template binding. Absent on a non-reply.
  replyParent?: ReplyParent | null;
  // A reply whose quote the row before already shows: the same author answering
  // the same line, as obby and goguma tag every chunk of a split reply.
  replyContinued?: boolean;
  alt?: boolean;
  key: string | number;
  // Divider row
  divider?: string;
  // An unread divider: the boundary it marks, and whether it is the one held
  // from before an absence (buffers.pauseReading).
  after?: number;
  held?: boolean;
  dateStr?: string;
  awayMessage?: string;
  awayAt?: string;
  backAt?: string;
  clearedAt?: string;
  // Consolidation row (from consolidateRows)
  consolidation?: boolean;
  groups?: ConsolidationGroup[];
  time?: string;
  firstId?: number | string | null;
  lastId?: number | string | null;
  // The rows the summary folded, and whether they are drawn under it (#1430).
  rows?: readonly RenderRow[];
  expanded?: boolean;
  // Display-collapsing tags (mutated by collapseDisplay)
  continuationAuthor?: boolean;
  continuationTime?: boolean;
  // A NOHIGHLIGHT ignore rule matched — suppress the highlight tint (#301).
  nohilight?: boolean;
  // The row whose action menu is open.
  selected?: boolean;
  // A highlight rule matched — server stamp (m.matched) OR live client eval
  // (#349), so a freshly added rule tints scrollback without a reload.
  highlight?: boolean;
}

// Ignore-confirm modal target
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
const highlights = useHighlightRulesStore();
const relayBots = useRelayBotsStore();
const nicks = useNickColors();
const { isMobile, canHover } = useViewport();

const actionItalic = computed(() => !!settings.effective('look.action.italic'));
// Hover action bar toggle (#392). Off → the bar never renders and a left-click
// on a message opens the action menu instead (onMessageRowClick). No bar on a
// device with no hover either (barsOn), where a tap opens the menu regardless.
const hoverActions = computed(() => !!settings.effective('look.message.hover_actions'));
// The message whose action menu is open — set when a tap (touch) or, with the
// hover bar toggled off, a click (desktop) opens it (onMessageRowClick). Gives
// the row a `selected` background so users with no hover can see which message
// the menu targets (#392). Cleared when the menu closes.
const selectedMessageId = ref<number | null>(null);
// Own nick: the theme's colour, or the one we published on this network (#1452).
const selfColor = computed<string | null>(() => nicks.selfColorOn(buffer.value?.networkId) ?? null);
// Compact mode uses its own format setting so users can run the per-line
// time column at lower precision (default HH:mm) without affecting their
// standard-layout timestamps. Note: `tsFormat` is referenced via `time()`
// inside the collapseDisplay formatter too, so the timestamp-collapse
// granularity follows the active format automatically.
const tsFormat = computed(() =>
  settings.effective(
    compactMode.value ? 'look.buffer.time_format_modern' : 'look.buffer.time_format',
  ),
);

const scroller = ref<HTMLElement | null>(null);
const stickToBottom = ref(true);

// The traditional layout's nick column is as wide as the widest nick drawn
// (#1405), and while a buffer is open it only ever grows. A column that also
// shrank would rewrap every line each time the widest nick's row left the
// loaded window, and again when that nick next spoke. This is the widest the
// column has been for this buffer, in px, handed back to the rows as its
// floor (--nick-col-floor); 0 is no floor yet. Written to the element by
// hand, not bound: a bound style would draw the whole list a second time for
// every buffer opened, to add one property.
//
// The floors are also what lines the rows' columns up (#1639). Each row is a
// grid of its own, its time and nick columns no narrower than the floors, and
// the floors are the widest of each that any row has needed
// (measureColumns). The rows were subgrids of the list once, and the list's
// own tracks did this; Safari laid every row out again for each line added.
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
// The font the floor was measured in: pixels from another size mean nothing.
let nickColumnFont = '';
// The reader's own limits on the column (WeeChat's prefix_align_min/max), in
// characters, 0 for none. useTheme hands them to the stylesheet; here they
// say when to look for nicks the maximum cut short, and when a floor measured
// under other limits is void.
const nickColumnMax = computed(
  () => Number(settings.effective('look.message.traditional.nick_column_max')) || 0,
);
const nickColumnMin = computed(
  () => Number(settings.effective('look.message.traditional.nick_column_min')) || 0,
);

// Mark the cells whose text the maximum cut short, so each shows its `+`.
// Only layout knows which those are: a display name, a mode glyph and the
// font all change how wide a nick draws. Every read before any write, so the
// pass costs one layout however many rows are loaded.
function markClippedNicks() {
  const el = scroller.value;
  if (!el || compactMode.value || nickColumnMax.value <= 0) return;
  const texts = Array.from(el.querySelectorAll<HTMLElement>('.line > .prefix > .prefix-text'));
  // A cut cell's text has already given a character up to its `+`, so what it
  // is measured against is the room both have together. Measured against its
  // own box, a name that came to fit exactly would stay cut forever.
  // These widths are whole pixels and a character is not, so two rounded
  // parts can come to a pixel less than the rounded whole: a pixel over is
  // still a fit.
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

// Raise the floors to what the rows need. A row's time cell fills its
// column, which is the floor or the time's own width, whichever is more; its
// nick cell is as wide as its own text and sits at the column's end. So the
// two boxes say what the row needs. Every row at every look: a cell can
// change width in ways nothing here hears of (text zoom, a late font), and
// once the list is laid out a box costs next to nothing to read. Every read
// before the one write, so the pass costs one layout.
// ⚠ The cells' boxes, not the row's resolved `grid-template-columns`: Firefox
// takes about 2ms to answer that for each row, and a buffer has 500.
function measureColumns() {
  const el = scroller.value;
  if (!el || compactMode.value) return false;
  const cs = getComputedStyle(el);
  const font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
  if (font !== nickColumnFont) {
    nickColumnFont = font;
    // Drop the stale floors; the reads below are of the columns they leave.
    resetColumnFloors();
  }
  let nickFloor = nickColumnFloor;
  let timeFloor = timeColumnFloor;
  for (const row of el.querySelectorAll(':scope > .line')) {
    const timeCell = row.firstElementChild;
    const nickCell = timeCell?.nextElementSibling;
    if (!timeCell?.classList.contains('time') || !nickCell?.classList.contains('prefix')) continue;
    // A list that is not laid out (its pane hidden) has no widths, and
    // raises nothing.
    const nickWidth = nickCell.getBoundingClientRect().width;
    const timeWidth = timeCell.getBoundingClientRect().width;
    if (timeWidth > timeFloor) timeFloor = timeWidth;
    if (nickWidth > nickFloor) nickFloor = nickWidth;
  }
  // Any difference at all: the floors are all that lines the rows up.
  if (nickFloor > nickColumnFloor || timeFloor > timeColumnFloor) {
    setColumnFloors(nickFloor, timeFloor);
    return true;
  }
  return false;
}

// A nick's cell can change width with no row drawn: a display name or a
// member's rank arriving after the lines did. Those are changes inside the
// list's own DOM, so watch that, and look again once per frame at most.
let nickColumnObserver: MutationObserver | null = null;
let nickColumnFrame = 0;
function scheduleAfterDraw() {
  if (nickColumnFrame) return;
  nickColumnFrame = requestAnimationFrame(() => {
    nickColumnFrame = 0;
    // Wider columns rewrap the lines, and no draw is on its way to follow
    // the bottom down as one does for a new line.
    const el = scroller.value;
    if (afterDraw() && el && stickToBottom.value) el.scrollTop = el.scrollHeight;
  });
}
// The floors are written to the list's own `style`: not news.
// Nor is a hover bar coming or going, which changes no cell's width and
// happens with every row the pointer crosses.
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
// list: see composables/expandedRuns.
function isRunExpanded(run: readonly { key: string | number }[]): boolean {
  const sets = expandedRuns.value;
  if (sets.length === 0) return false;
  const open = sets.find((keys) => run.some((r) => keys.has(r.key)));
  if (!open) return false;
  // In place, and not a change anyone is told about: the answer for this run
  // is the same before and after.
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
  // The rows open under the summary. A reader at the bottom who opens the
  // last summary would see nothing happen, so follow the new rows down, but
  // never so far that the summary they clicked leaves the top of the view.
  if (wasPinned && line?.isConnected) {
    const above = line.getBoundingClientRect().top - el.getBoundingClientRect().top;
    el.scrollTop = Math.min(el.scrollHeight - el.clientHeight, el.scrollTop + above);
  }
  // No scroll event says the list got taller: a reader left short of the
  // bottom would still count as pinned, and the next line would pull them
  // off the rows they just opened.
  stickToBottom.value = el.scrollHeight - el.scrollTop - el.clientHeight < 30;
  setStuckToBottom(stickToBottom.value);
}

// Open or close a deleted line's words (#1593). The line grows by what it
// said, so the bottom is handled as an opened run's is.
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

// Unread-divider visibility tracking. The divider is pinned for the whole
// visit (dividerAfterId snapshot). The "Jump to unread" button exists to catch
// the case where you land in a channel and the marker is off-screen, so it
// surfaces only while the marker has not been seen this visit, and stays until
// it is (#1697: it used to retire after five seconds, #246, which was sooner
// than people reached for it; the apps never timed theirs). Seen/element reset
// on buffer switch. An IntersectionObserver on the (single) divider element
// drives setUnreadAnchor: off-screen-and-unseen surfaces the button with an
// up/down arrow, on-screen clears it and flips unreadSeen.
let unreadDividerEl: HTMLElement | null = null;
let unreadObserver: IntersectionObserver | null = null;
let unreadSeen = false;
// The jump asked for is openAtUnread's, not the button's.
let unreadJumpOpening = false;
// The marker moved while nobody was at this client: it is a new absence's, and
// nobody has seen it (checkUnreadOnReturn).
let unreadMovedAway = false;
// The marker's place has been looked at this visit, with the buffer's own
// lines in the list. Not before: a buffer opened as a shell shows the few live
// lines that reached it since connect until its backlog lands, and the marker
// sits just above them, in view. Counted as seen there, it never got its
// button once the backlog put it a screen or ten above (#1611).
let unreadJudged = false;

// A jump's slice is what it is, on a shell too: its marker is judged as drawn,
// once the slice is in.
function unhydrated(): boolean {
  const b = buffer.value;
  return !!b?.unseeded && (!b.detached || awaitingSlice.value);
}
// A jump was asked for on a shell and its slice has not landed: the list still
// holds the shell's lines. Not the store's loadingHistory, which is up again
// the moment the slice is in and the pager reaches for an older page.
const awaitingSlice = ref(false);
// A judgment was put off for a shell's lines this visit.
let unreadPutOff = false;

function evaluateUnread(entry: IntersectionObserverEntry): void {
  // Nobody is at this client: a divider that mounts in view has not been seen
  // by anyone. checkUnreadOnReturn settles it when they come back.
  if (!isAttended()) return;
  // Nor are a shell's stray lines the buffer: judgeUnread settles it when the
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
  // Off-screen. Stay quiet once the marker has been seen this visit — new
  // messages shoving the divider off the top (while you read the live tail)
  // must not re-summon it (#246).
  if (unreadSeen) {
    setUnreadAnchor(null);
    return;
  }
  const top = entry.boundingClientRect.top;
  const rootTop = entry.rootBounds?.top ?? scroller.value?.getBoundingClientRect().top ?? 0;
  setUnreadAnchor(standIn || top < rootTop ? 'up' : 'down');
}

// At buffer entry the IntersectionObserver hasn't delivered its first callback
// yet — and if new messages shove the marker off-screen before it does, the
// only state IO ever reports is "off-screen", which would wrongly surface the
// button (#246). Seed unreadSeen synchronously from the divider's geometry
// right after the entry scroll settles, so a marker that was on screen when you
// arrived counts as seen even if it scrolls away a moment later.
function seedUnreadSeen(): void {
  // As evaluateUnread: nobody here has seen anything.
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

// The backlog has landed and the list is at its tail: where is the marker?
// The observer cannot be left to say. A marker that was off screen above a
// shell's stray lines is off screen still, which is no change to report, and
// the scroll reset that comes with the new rows has just taken the button
// down (#1611).
function judgeUnread(): void {
  if (unreadJudged || !isAttended() || unhydrated()) return;
  const el = scroller.value;
  const divider = unreadDividerEl;
  if (!el || !divider) return;
  unreadJudged = true;
  // What the observer saw over a shell's lines and has not said yet is not
  // news about these rows. Only then: on a buffer that came with its rows, a
  // sighting not yet delivered is a real one.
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

// Someone is back at this client (useAttention). Lines that landed while they
// were gone drew a divider nobody saw, and may have pushed it off screen, so
// the visit's seen state starts over and the button is offered again. Only
// then: a marker that sat through the absence where it was (nothing landed)
// is the one they have already seen, or already been offered.
function checkUnreadOnReturn(): void {
  if (unreadJudged && !unreadMovedAway) return;
  unreadMovedAway = false;
  unreadSeen = false;
  unreadJudged = false;
  judgeUnread();
}

// Vue function ref on the unread divider: called with the element when it
// mounts and null when it unmounts (e.g. dividerAfterId reset to 0). Keep the
// observer pointed at the live element across re-renders. The param type is
// Vue's VNodeRef union; this ref only ever binds a native <div>, but guard
// with instanceof so the observer is never handed a non-Element (a no-op,
// not a throw, if a component instance ever slipped through).
function setUnreadDividerEl(el: Element | ComponentPublicInstance | null): void {
  const next = el instanceof HTMLElement ? el : null;
  if (next === unreadDividerEl) return;
  if (unreadDividerEl && unreadObserver) unreadObserver.unobserve(unreadDividerEl);
  unreadDividerEl = next;
  if (next && unreadObserver) unreadObserver.observe(next);
  else if (!next) setUnreadAnchor(null);
}

const buffer = computed(() => (networks.activeKey ? buffers.byKey(networks.activeKey) : null));

// The boundary the unread marker is drawn for, null when none is: the store's
// (dividerAfterId) or the one held from before an absence.
const unreadDrawnAfter = computed<number | null>(
  () => renderRows.value.find((r) => r.divider === 'unread')?.after ?? null,
);
// The marker on screen is standing in for one older than the rows held: it is
// drawn above the first of them, and seeing it there is not seeing the place
// it marks (the jump fetches that).
function unreadIsStandIn(): boolean {
  const buf = buffer.value;
  const after = unreadDrawnAfter.value;
  return (
    !!buf && after != null && !!buf.hasMoreOlder && buf.oldestId != null && buf.oldestId > after
  );
}

// The store holds a buffer's rows in id order, the order they were stored
// in and the one its paging cursors and unread boundary are kept in. Shown
// by time (lib/messageOrder): a line fetched after the fact (`replay`, a gap
// filled from the network's history) was stored after the rejoin it
// precedes, and by id it would sit under that join. Every read below that
// is about what is on screen (the scroll anchors, the dividers, the tail)
// takes this order; the pagers read the store's ends (buf.oldestId).
const stored = computed(() => orderByTime(buffer.value?.messages || []));
// What is drawn: the stored rows, then what we sent that has not gone yet.
// ⚠ Everything that reads the list's ends (the scroll anchors, the new-below
// count, the loading notice) reads `stored`: a pending row has no id, and as
// the tail it would hide every arrival above it from them.
const messages = computed(() =>
  pendingRows.value.length ? [...stored.value, ...pendingRows.value] : stored.value,
);

// What we sent to this buffer that the network's send queue is still holding
// (#1326), as rows of our own at the foot of the list, dimmed until each goes.
// Id-less, like an ephemeral status line: no actions, no anchor, no count.
// Not under a detached slice: they belong after the live tail, not after it.
const NO_PENDING: ChatMessage[] = [];
const pendingRowCache = new Map<string, ChatMessage>();
const pendingRows = computed((): ChatMessage[] => {
  const b = buffer.value;
  const held = b && b.networkId != null ? networks.states[b.networkId]?.sendPending : null;
  if (!b || b.networkId == null || b.detached || !held?.length) {
    pendingRowCache.clear();
    return NO_PENDING;
  }
  const networkId = b.networkId as number;
  const nick = networks.states[networkId]?.nick ?? '';
  const rows: ChatMessage[] = [];
  const seen = new Set<string>();
  for (const p of held) {
    if (buffers.findByTarget(networkId, p.target) !== b) continue;
    // One object per held message while it waits, so its row is not rebuilt
    // each time something else about the network changes.
    const key = `${networks.activeKey}|${p.id}|${nick}`;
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
        pending: true,
      };
      pendingRowCache.set(key, row);
    }
    rows.push(row);
  }
  for (const key of pendingRowCache.keys()) if (!seen.has(key)) pendingRowCache.delete(key);
  return rows.length ? rows : NO_PENDING;
});

// "Loading messages…" vs "No messages yet.": an empty list whose buffer is
// unhydrated (fresh-connect shell / wiped detach slice) or mid-fetch is
// LOADING — content exists server-side and a fetch is in flight or will fire
// as soon as the socket allows (useBufferHydration). Only a hydrated empty
// buffer is genuinely "no messages". Empty-list-only on purpose: loadingHistory
// is also true during scrollback paging, where injecting a notice above the
// viewport would shift scrollTop (see the comment atop the template).
const initialLoading = computed(() => {
  const b = buffer.value;
  if (!b || b.networkId == null || stored.value.length) return false;
  return b.loadingHistory || b.unseeded || b.pendingRefetch;
});

// The app-scoped system buffer has no network (and no self nick).
const selfNickRaw = computed(() => {
  const b = buffer.value;
  return (b && b.networkId != null ? networks.states[b.networkId]?.nick : null) || null;
});
// Lowercased for the two shared helpers that take it that way (smartHidesMode,
// which the apps port, and the nick splitter's set). Compare a nick against
// our own with nickIsSelf, which folds by the network's casemapping.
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
    // For a `=nick` DCC chat the speaker is the peer, not the buffer name —
    // adding `=bob` would colour the sigil and make it a mention candidate.
    set.add(dccChatPeer(b.target));
  }
  const sn = b.networkId != null ? networks.states[b.networkId]?.nick : undefined;
  if (sn) set.add(sn);
  return set;
});

// Compact rows from a day other than today carry the date before the time,
// as Discord's do (look.buffer.date_format_modern; empty = never).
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

// A line's time on its author's clock (#1450), where their time zone is known:
// from their metadata, or one set on them. Not on our own lines, and not on a
// relayed author's: the zone would be that of whoever shares their nick here.
function timeTitle(m: ChatMessage | undefined): string | undefined {
  if (!m?.nick || m.self || m.relayBot) return undefined;
  if (m.type !== 'message' && m.type !== 'action' && m.type !== 'notice') return undefined;
  const zone = networks.metadataFor(buffer.value?.networkId, m.nick)?.tz;
  return zone
    ? theirTimeTitle(m.nick, m.time, zone, is12Hour(tsFormat.value as string))
    : undefined;
}

// Drops the /clear marker for the currently-active buffer. Wired to the
// "Show earlier messages" button on the cleared divider; the server's
// buffer-cleared fan-out echoes back and clearedBeforeId reverts to 0.
function onUnclearClick(): void {
  const b = buffer.value;
  // /clear never applies to the app-scoped system buffer (no network).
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

// Per-message action-bar wiring (issue #117). The hover bar renders the
// actions built by useMessageActions; the ignore confirmation modal and the
// reply hand-off to the composer are owned here so the action callbacks don't
// need to know which view they live in (mirrors MemberList's pattern).
const messageActions = useMessageActions();
const ignoreTarget = ref<IgnoreTarget | null>(null);

function eligibleForActions(m: ChatMessage | undefined | null): boolean {
  if (!m || m.id == null) return false;
  return m.type === 'message' || m.type === 'action' || m.type === 'notice';
}

// The row types whose prefix is a nick (coloured as one): messages and notices.
function nickRow(m: ChatMessage | undefined): boolean {
  return m?.type === 'message' || m?.type === 'notice';
}
// The one head that is a person's name with everything that comes with it
// (the NickRef, its glyph and menu, the author's tile): a plain message.
function nickHead(m: ChatMessage | undefined): boolean {
  return m?.type === 'message';
}

// The rows the compact layout gives a head line and folds into runs: see
// headedType (collapseDisplay owns the run rule).
function compactHead(m: ChatMessage | undefined): boolean {
  return compactMode.value && headedType(m?.type);
}

// What a non-nick head is captioned: the prefix the standard layout prints
// (`-nick-`, `E2E`, `CTCP`, `DCC`, the system line's network), except the
// server buffer's own text, whose `--` is a column marker, not a name — the
// network's name instead, as the apps caption it (a neutral "Server" until
// the networks store can say it).
function headCaption(m: ChatMessage | undefined): string {
  if (m?.type === 'motd') {
    const id = buffer.value?.networkId;
    return (id != null ? networks.networkById(id)?.name : null) || 'Server';
  }
  return prefixText(m);
}

// A non-nick head's colour: the prefix's, except the server buffer's text,
// whose caption is the network's name — in the network's hashed colour, as
// the system buffer prints it (the standard layout's `--` stays muted).
function headStyle(m: ChatMessage | undefined): CSSProperties | null {
  if (m?.type === 'motd') {
    const c = nicks.color(headCaption(m));
    return c ? { color: c } : null;
  }
  return prefixStyle(m);
}

// Who a headed row is from, for folding a run and for its tile: the nick
// where there is one, else the caption, so two networks' system lines never
// share a head.
function headAuthor(m: ChatMessage | undefined): string {
  return nickRow(m) ? (m?.nick ?? '') : headCaption(m);
}

// The tile a head draws with avatars on: the author's, or a placeholder
// glyph for a notice and for the network's own voice (see NickAvatar).
function avatarMark(m: ChatMessage | undefined): 'notice' | 'server' | null {
  if (nickHead(m)) return null;
  return m?.type === 'notice' ? 'notice' : 'server';
}

// A tap on the author's tile opens their menu, as the nick does. A
// placeholder tile is not a person: the tap falls through to the row, where
// a phone (no hover bar) opens the message menu from any part of it.
function onAvatarClick(e: MouseEvent, m: ChatMessage | undefined): void {
  if (!nickHead(m)) return;
  e.stopPropagation();
  e.preventDefault();
  onNickMenu(e, m?.nick, m);
}

// One stable context for every row — the handlers read `buffer.value` at call
// time, so there's no need to rebuild it per message (the bar re-evaluates for
// up to 500 rows on each render). `run()` is handed this on click.
const actionContext: MessageContext = {
  get networkId() {
    return buffer.value?.networkId ?? 0;
  },
  onReply: (msg) => {
    if (!msg.nick) return;
    // A line with a msgid gets a real reply (#993): pending in the status bar,
    // sent with the next line. Either way the composer addresses them — that's
    // what a client without replies sees, and the reply line hides it for us.
    const key = networks.activeKey;
    // Your own line (#997): nobody to address — `yournick: ` would read as
    // talking to yourself to everyone else (halloy skips it too). So the reply
    // tag is all it is, and the network must still carry one at the click: the
    // bar or menu may have been built before it dropped (buildItems snapshots).
    // A pending reply to someone else goes first, with the `nick: ` its Reply
    // put in the draft, or this one would go out still addressed to them.
    // The same holds in a DM, where the line goes to them anyway (#1015).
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
  // Quote (#1119): the line as plain text above the draft. The row is the
  // displayed one, so a relayed line already names the person inside the
  // envelope; unwrapping it again would misread a bridge's reply whose address
  // was stripped to leave `<bob> hi`.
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

// Lines that can carry reactions: the chat lines a reaction can reply to, on a
// network (the system buffer's ids are their own sequence — see
// reactions.noteFromEvents). Cheap enough to run per rendered row; the chip row
// itself renders nothing when no reactions stand on the line.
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

// The hover bar is drawn for the row in use and no other (#1639). Every row
// used to carry one, hidden: half of what a buffer cost to open. Two rows can
// be in use at once: the one under the pointer, and the one the keyboard's
// focus is in, so a bar being tabbed through stays while the pointer wanders.
// MessageRow turns the two ids into each row's `active`.
const hoverRowId = ref<number | null>(null);
const focusRowId = ref<number | null>(null);
provide(ROWS_IN_USE, { hover: hoverRowId, focus: focusRowId });
const barsOn = computed(() => canHover.value && hoverActions.value);
watch(barsOn, (on) => {
  // Turned on with the pointer already on a row: that row's.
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
// A finger on a screen that also has a mouse (a touch laptop) hovers nothing:
// its tap opens the menu, as on a phone (onMessageRowClick).
let lastPointerType = '';
// A button of the bar held down. Its bar stays until the press ends, wherever
// the pointer strays meanwhile: a bar taken away and drawn again is other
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
// A line arriving, a scroll by wheel or key, another buffer: the rows move
// with the pointer still. No pointer event says so; ask what is under it now.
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
// The keyboard's focus alone: a click on a link focuses it too, and its row's
// bar would stay up after the pointer left.
function onListFocusIn(e: FocusEvent) {
  const at = e.target as Element | null;
  const id = barsOn.value && at?.matches(':focus-visible') ? rowIdAt(at) : null;
  if (id !== focusRowId.value) focusRowId.value = id;
}
// ⚠ Where the focus is going, not where it is: between the two events it is
// nowhere, and a bar taken away then is gone before the Tab that was headed
// for it lands.
function onListFocusOut(e: FocusEvent) {
  if (focusRowId.value != null && rowIdAt(e.relatedTarget) !== focusRowId.value) {
    focusRowId.value = null;
  }
}

// Click/tap → message action menu (#392). The entry point whenever the hover
// action bar isn't doing the job: always on touch (no hover), and on desktop
// when the bar is toggled off. When the bar IS on (desktop default), a left-click
// stays a plain text click. A right-click opens the same menu either way (below).
function onMessageRowClick(e: MouseEvent, m: ChatMessage | undefined | null): void {
  if (barsOn.value && lastPointerType !== 'touch') return;
  if (!eligibleForActions(m)) return;
  // Clicks on a link follow the link; clicks on a nick are handled by NickRef
  // (which stops propagation), so they never reach here.
  if ((e.target as Element | null)?.closest('a')) return;
  // Don't pop the menu out from under a text selection (drag-select on desktop,
  // long-press select on touch) — let the user keep/copy their selection.
  const sel = window.getSelection();
  if (sel && !sel.isCollapsed) return;
  selectedMessageId.value = m?.id ?? null;
  // Pass the row as the trigger so a second tap on the same message toggles its
  // menu closed (matches the nick menu), instead of just reopening it.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  messageActions.openMenu(
    m as any,
    actionContext,
    e.clientX,
    e.clientY,
    e.currentTarget as Element,
  );
}

// Right-click → our menu (#1710): the nick's on a nick, the message's anywhere
// else on its line. The browser keeps its own over selected text (copy, look
// up), over a link or media (copy link, save image), and on touch, where a long
// press is how text gets selected.
//
// ⚠ Selected when the button went down, not now: on a Mac the right click itself
// selects the word under the pointer before `contextmenu` is sent, so asking
// here would find a selection every time. And under the pointer, not anywhere:
// the browser's menu over a link leaves the link selected, and every right-click
// after it would be the browser's too. Null when no such press came first (the
// keyboard's menu key).
let selectedAtPress: boolean | null = null;
// Set while a right-click opens a nick's menu: see onNickMenu.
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
  // The boxes are the text's own; this much more closes the gap between lines.
  const gap = 3;
  for (let i = 0; i < sel.rangeCount; i++) {
    for (const box of sel.getRangeAt(i).getClientRects()) {
      if (x < box.left || x > box.right) continue;
      if (y >= box.top - gap && y <= box.bottom + gap) return true;
    }
  }
  return false;
}
// Settles whose menu it is, ahead of the row's handler, and takes the nicks: one
// place for every line that prints one, folded joins included.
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
function onMessageRowContextMenu(e: MouseEvent, m: ChatMessage | undefined | null): void {
  if (browserMenu || !eligibleForActions(m)) return;
  e.preventDefault();
  // The word the click itself picked, which would stay lit behind the menu. A
  // selection elsewhere goes too, as it does with any click off it.
  listSelection()?.removeAllRanges();
  selectedMessageId.value = m?.id ?? null;
  // No trigger: a second right-click moves the menu instead of toggling it.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  messageActions.openMenu(m as any, actionContext, e.clientX, e.clientY);
}

// ─── Nick interactivity (#238) + mode-prefix glyph (#376) ──────────────────
// Message-list nicks behave exactly like their nicklist entry: a tap or
// right-click opens the shared member-action menu — Reply, Copy
// Nickname, whois, DM, note, ignore, and op-gated kick/ban/op/voice.
// The menu and ignore modal are owned here, mirroring MemberList's pattern.
const memberActions = useMemberActions();
const contextMenu = useContextMenu();
const whois = useWhoisStore();

// Clear the selected-message highlight (declared up top) whenever the shared
// context menu closes — tap an item, tap outside, or Escape (#392).
watch(
  () => contextMenu.state.open,
  (open) => {
    if (!open) selectedMessageId.value = null;
  },
);

const showModePrefix = computed(() => !!settings.effective('look.nick.show_mode_prefix'));

// Look up a speaker in the active buffer by folded nick — servers send
// case-variant nicks, so we never key on exact casing. Folded by the network's
// casemapping (#1425): under rfc1459 `foo[m]` and `foo{m}` are one nick, and a
// line said as one keeps its `@` when the member list holds the other.
function nickMember(nick: string): BufferMember | undefined {
  const b = buffer.value;
  if (!b || !nick) return undefined;
  const fold = folderFor(b.networkId);
  const folded = fold(nick);
  return b.members?.find((m) => m.nick === nick || fold(m.nick) === folded);
}

// The current user's own modes in the active channel, gating the operator
// actions in the nick menu (mirrors MemberList's selfModes).
const selfModes = computed<string[]>(() => {
  const me = selfNickRaw.value ? nickMember(selfNickRaw.value) : undefined;
  return me && Array.isArray(me.modes) ? me.modes : [];
});

// The network's PREFIX the glyph is read against.
const memberPrefix = computed(() => networks.prefixFor(buffer.value?.networkId));

// The author's channel modes for the prefix glyph — channel buffers only (DMs
// and the system buffer carry no modes). Returns undefined (no glyph) when the
// speaker isn't a current member, e.g. backlog from someone who has since left.
// Called per message row at render, so short-circuit when the glyph is off (the
// default) to skip the per-row member-list scan entirely.
function authorModes(m: ChatMessage | undefined): string[] | undefined {
  if (!showModePrefix.value || !m?.nick) return undefined;
  // A relayed name isn't a channel member: a nicklist hit would be a
  // spelling coincidence decorating a visitor with a local `@`. Here, so
  // every layout's head agrees.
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

// `m` is the source message, used only to recover a userhost for a speaker who
// is no longer in the member list — so whois/ban masks still work on backlog.
// Omit it for nicks where the message's userhost belongs to someone else (e.g.
// the kicked user in a kick line).
function onNickMenu(e: MouseEvent, nick: string | undefined, m?: ChatMessage): void {
  if (!buffer.value) return;
  // Nicks open on left-click, so pass the clicked element as the trigger:
  // re-clicking the same name toggles its menu closed, like the kebab menus.
  // A right-click passes none, so a second one moves the menu (as in MemberList).
  const trigger = nickRightClick ? null : ((e.currentTarget as Element | null) ?? null);
  // Relay virtual speaker (#277): the displayed author is the embedded speaker,
  // not a real IRC user, so the full member menu (DM, ignore, kick, ban) is
  // meaningless. Give it a trimmed menu aimed at the relayed nick instead.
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
  // Prefer the live member (modes for op-gating, host for a clean ban mask);
  // fall back to the message's own userhost so a departed speaker stays
  // actionable.
  const member: MemberLike = nickMember(nick) ?? { nick, ...parseUserHost(m?.userhost) };
  memberActions.openMenuFor(member, nickMenuContext(), e.clientX, e.clientY, trigger);
}

// Context menu for a relayed virtual speaker (#277). Only the actions that make
// sense for a name with no IRC presence: address them in a reply (the bridge
// carries it back the other way) and copy the name — both targeting the relayed
// nick. View Profile, by contrast, opens the relay *bot's* profile: it's the
// only real IRC entity here, so its whois actually resolves.
function openRelayNickMenu(
  nick: string,
  bot: string,
  networkId: number,
  x: number,
  y: number,
  triggerEl: Element | null = null,
  // A RELAYMSG line (#1700): the network named this speaker, so there is no
  // chain to follow and a mark on the name would land on whoever holds it.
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
      // Chained bridges (#801). This name is only *shown* because a bot said
      // it, so when it turns out to be another bridge there's nowhere else to
      // mark it from — it's in no member list, and its profile is the outer
      // bot's. Marking here makes the next hop unwrap and the real speaker
      // appear; unmarking is how a mark landed on a quoted human comes off.
      //
      // A toggle, not a "mark" button, and reading live state rather than
      // assuming: this row CAN belong to an already-marked bot — a marked hop
      // that says something in its own voice ends the chain on itself. Marking
      // it again would re-upsert with an empty pattern, which the server takes
      // as a write and fans out, silently dropping a custom template the user
      // set with `/relay add <nick> <pattern>`. Same wording and shape as the
      // profile modal's toggle, which is the other way to reach this.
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

// The "via" affordance shown next to a re-attributed relay line (#277) in the
// standard layout: the bracketed `[source]` tag at the head of the body (the
// compact head prints the source beside the nick, unbracketed). Only rendered
// when the line has a source — one its envelope carried, or the fixed one set
// on the bot's mark (#1620); the template gates on relaySource — so a bare
// `<nick> message` relay from a bot with neither
// shows no tag and the re-attributed nick just reads as the speaker. The title
// (set in the template) still names the bot, so provenance is one hover away.
function relayLabel(m: ChatMessage | undefined): string {
  return m?.relaySource || '';
}

// Whether a row's author is the user, where the name alone must not decide:
// a RELAYMSG name (#1700) is anyone's to take on the far side, so it is never
// you. Undefined leaves it to the name, as for every other row, a marked
// bot's included (a bridge echoing you back is you).
function relaySelf(m: ChatMessage | undefined): boolean | undefined {
  return m?.relay ? false : undefined;
}

// A marked bot's /me, drawn as the speaker's (#1684), while it has words to
// show: a deleted one is its placeholder, as any deleted action is.
function relayedAction(m: ChatMessage | undefined): boolean {
  return m?.type === 'action' && !!m.relayBot && !m.redaction;
}

// How narrow a modern head may squeeze a source label: four characters, or the
// whole label when it's shorter. As a fixed CSS floor, 4ch padded `Web` out to
// four and left a gap ahead of the time.
function relaySourceFloor(source: string): string {
  return `${Math.min(4, [...source].length)}ch`;
}

// A coloured nick mention inside message text (emitted by RenderSegments). The
// mentioned user isn't the message author, so there's no userhost to recover
// from the row — pass the nick alone and let onNickMenu resolve a live member
// (or fall back to a bare-nick menu).
function onMentionMenu(nick: string, e: MouseEvent): void {
  onNickMenu(e, nick);
}

// The event-noise tier (#666). One enum answers "which presence events survive"
// for this device class; everything below it only tunes the survivors.
const eventMode = computed(() => asEventMode(settings.effective(eventModeKey(isMobile.value))));
const smartFilterEnabled = computed(() => eventMode.value === 'smart');
const smartFilterDelayMs = computed(
  () => ((settings.effective('chat.smart_filter_delay') as number) || 0) * 60_000,
);
const smartFilterUnmaskMs = computed(
  () => ((settings.effective('chat.smart_filter_join_unmask') as number) || 0) * 60_000,
);
const smartFilterJoin = computed(() => !!settings.effective('chat.smart_filter_join'));
const smartFilterQuit = computed(() => !!settings.effective('chat.smart_filter_quit'));
const smartFilterNick = computed(() => !!settings.effective('chat.smart_filter_nick'));
const smartFilterMode = computed(() => !!settings.effective('chat.smart_filter_mode'));

// At the `none` tier there are no event rows left to fold, so the consolidation
// pass is skipped outright rather than run over a stream it can't match.
const consolidateEnabled = computed(
  () => eventMode.value !== 'none' && !!settings.effective('chat.consolidate_joins'),
);
const consolidateMaxNames = computed(
  () => (settings.effective('chat.consolidate_max_names') as number) || 5,
);

const showEventHost = computed(() => !!settings.effective('chat.show_event_host'));
const showJoinAccount = computed(() => !!settings.effective('chat.show_join_account'));
// Mode changes as sentences, or as their letters alone (#1656).
const modeWords = computed(() => settings.effective('chat.mode_words') !== false);

const collapseAuthorsEnabled = computed(
  () => !!settings.effective('look.message.collapse_authors'),
);
const collapseAuthorsWindowMs = computed(
  () =>
    Math.max(0, (settings.effective('look.message.collapse_authors_window') as number) || 0) *
    60_000,
);
const collapseTimestampsEnabled = computed(
  () => !!settings.effective('look.message.collapse_timestamps'),
);

// look.message.layout: traditional / modern. Modern is `compact` in this
// file's own names (its classes, this computed), from before the layouts were
// renamed; the settings moved, the code did not. Compact swaps the three-column rows
// for a two-line stack (head: who + time, body below) on headed rows
// (`headed`); actions and activity events stay single-line. A mobile-width
// viewport is always compact: the grid does not fit a phone.
const compactMode = computed(
  () => isMobile.value || settings.effective('look.message.layout') === 'modern',
);

// Compact mode forces author collapsing — the head is the only place the
// nick appears, and without collapsing the buffer is wall-to-wall headers.
// It ignores timestamp collapsing: a message's time lives on its head, so
// every head shows one and continuation rows show none. Every headed type
// collapses there (#1180), in runs of its own: a notice's head carries the
// nick as a message's does, where the standard layout's `-nick-` prefix is
// the line's, and the server's own text folds under the network's name.
const effectiveCollapseAuthors = computed(() => compactMode.value || collapseAuthorsEnabled.value);
// Avatars (#607) live in the compact layout only: the standard grid has no
// column for them. The setting is read here so the gutter class and the tile
// agree.
const showAvatars = computed(
  () => compactMode.value && settings.effective('look.message.avatars') === true,
);
const effectiveCollapseTimestamps = computed(
  () => !compactMode.value && collapseTimestampsEnabled.value,
);

// Self-presence on this buffer's network (network_away_state on the server):
// away is per network (#994), so each buffer draws its own network's markers.
// The server pseudo-buffer doesn't get presence markers — it's noise-only.

const awayState = computed((): AwayState | null => {
  const b = buffer.value;
  if (!b || b.networkId == null || b.target.startsWith(':server:')) return null;
  return networks.states[b.networkId]?.away || null;
});

// Away/back markers stop being useful once the user has been back a while —
// in slow buffers they linger forever otherwise. We hide both 30 min after
// backAt. The minute-ticking `now` ref drives the recompute so the markers
// disappear without needing a new message to trigger renderRows.
const PRESENCE_MARKER_TTL_MS = 30 * 60 * 1000;
const now = ref(Date.now());
// The day it is, for the rows that say theirs when it is another (`time`).
// Reactive, since a row draws again only when something it read changes.
const today = computed(() => formatDate(new Date(now.value).toISOString()));
let nowTimer: ReturnType<typeof setInterval> | null = null;
// The day turns on time, not up to a minute late: a line just after midnight
// would be dated as another day's, and yesterday's as today's.
let midnightTimer: ReturnType<typeof setTimeout> | null = null;
function armMidnight() {
  const next = new Date();
  next.setHours(24, 0, 0, 50);
  midnightTimer = setTimeout(() => {
    now.value = Date.now();
    armMidnight();
  }, next.getTime() - Date.now());
}

// Striped row types — chat-shaped events that receive .line.alt zebra striping.
// System events (join/part/quit/nick/mode/topic/etc.) are never striped, so
// smart-filtering them out can't desync the pattern. Authoritative parity is
// stored server-side on messages.alt per (network_id, target), computed at
// insert time across only these types.
const STRIPED_TYPES = new Set(['message', 'action', 'notice']);

// Keep transformed rows stable across appends, so their segment cache and child
// props can be reused. Weak keys follow the lifetime of the stored message.
const displayByMessage = new WeakMap<ChatMessage, ChatMessage>();

// The message rows of the draw before, by key: see the end of renderRows.
let rowsBefore = new Map<string | number, RenderRow>();
function sameFields(a: object, b: object): boolean {
  const keys = Object.keys(b);
  return (
    Object.keys(a).length === keys.length &&
    keys.every((key) => (a as Record<string, unknown>)[key] === (b as Record<string, unknown>)[key])
  );
}
// A reply's quoted line is made anew each pass when it is a relayed or a
// deleted one (useReplyQuote), so it is the same by what it holds.
function sameRow(a: RenderRow, b: RenderRow): boolean {
  const { replyParent: quoteA, ...restA } = a;
  const { replyParent: quoteB, ...restB } = b;
  if (!sameFields(restA, restB)) return false;
  return quoteA === quoteB || (!!quoteA && !!quoteB && sameFields(quoteA, quoteB));
}

// One-pass walk over messages to (a) decide which rows the smart filter
// should hide and (b) tag rows with alt-row striping.
const renderRows = computed((): RenderRow[] => {
  const list = messages.value;
  const buf = buffer.value;
  const out: RenderRow[] = [];

  const filterOn = smartFilterEnabled.value && !!buf?.speakers;
  const hideAllEvents = eventMode.value === 'none';
  const ownNickLc = selfLower.value;
  const delayMs = smartFilterDelayMs.value;
  const unmaskMs = smartFilterUnmaskMs.value;
  const fJoin = smartFilterJoin.value;
  const fQuit = smartFilterQuit.value;
  const fNick = smartFilterNick.value;
  const fMode = smartFilterMode.value;

  // "Did this nick speak in the window ending at `at`?" — the one comparison
  // both smart-filter branches make, differing only in whose name goes in: the
  // presence branch asks about an event's actor, the mode branch about each
  // nick it acted on. Hoisted out of the row loop below so an ordinary chat
  // line doesn't allocate a pair of closures it will never call.
  const lastSpokeOf = (nick: string): number | undefined =>
    buf?.speakers[nick.toLowerCase()]?.lastTime;
  const spokeRecently = (nick: string, at: number): boolean => {
    const lastSpoke = lastSpokeOf(nick);
    return lastSpoke != null && lastSpoke <= at && at - lastSpoke <= delayMs;
  };
  // Our own churn is never hidden. A rename is checked under BOTH nicks: nick rows carry no self
  // flag, and own-nick can land before the row renders, leaving the OLD name failing the test.
  const isOurs = (m: ChatMessage): boolean =>
    nickIsSelf(m.nick ?? '') || nickIsSelf(m.newNick ?? '');

  const dividerAfterId = buf?.dividerAfterId || 0;
  // Skip divider insertion entirely when there's nothing to mark (no pointer
  // yet, or pointer at 0 = brand-new buffer where every message is "first
  // time you're seeing this").
  let dividerInserted = dividerAfterId === 0;
  // The marker as it stood when nobody was left at this client
  // (buffers.pauseReading). It is drawn where it was until a row is shown
  // past the new boundary, and gives way to that one then.
  const heldAfterId = buf?.dividerHeldId || 0;
  let heldIdx = heldAfterId > 0 && heldAfterId < dividerAfterId ? -1 : null;

  // /clear marker. Filter is suppressed while the buffer is detached — a
  // search/highlight jump shows context around its anchor regardless of the
  // marker, so the user can peek without losing their fresh slate. clearedAt
  // gating means a buffer with no active clear emits no divider; we still
  // run the loop normally.
  const clearedBeforeId = !buf || ignoresClear(buf) ? 0 : buf.clearedBeforeId || 0;
  const clearedAt = !buf || ignoresClear(buf) ? null : buf.clearedAt || null;
  let clearedInserted = !clearedAt;
  const pushClearedDivider = () => {
    if (!clearedAt) return;
    out.push({ divider: 'cleared', clearedAt, key: 'cleared-divider' });
  };

  // Self-presence anchors. The away divider lands before the first message
  // newer than the user's last /away time; the back divider lands before the
  // first message newer than the matching /back. Anchoring by message time
  // (not id) means the markers stay correctly placed even if buffer history
  // was prepended later — message ids are insertion-order, but `time` reflects
  // when the message actually happened.
  const aw = awayState.value;
  const awaySinceMs = aw?.since ? Date.parse(aw.since) : null;
  const backAtMs = aw?.backAt ? Date.parse(aw.backAt) : null;
  const presenceExpired = backAtMs != null && now.value - backAtMs > PRESENCE_MARKER_TTL_MS;
  let awayInserted = !awaySinceMs || presenceExpired;
  let backInserted = !backAtMs || presenceExpired;

  // Day-change marker: WeeChat-style date line emitted before the first
  // visible message of each local calendar day (including the very first
  // message in the buffer). Tracked across the loop below.
  let lastDayKey = null;
  const pushAwayDivider = () => {
    if (!aw) return;
    out.push({
      divider: 'away',
      awayMessage: aw.message ?? undefined,
      awayAt: aw.since ?? undefined,
      key: 'presence-away',
    });
  };
  const pushBackDivider = () => {
    if (!aw) return;
    out.push({
      divider: 'back',
      awayAt: aw.since ?? undefined,
      backAt: aw.backAt ?? undefined,
      key: 'presence-back',
    });
  };

  const networkId = buf?.networkId;
  const bufTarget = buf?.target ?? '';
  const bufIsDm = !isChannelTarget(bufTarget) && !bufTarget.startsWith(':server:');

  for (let i = 0; i < list.length; i++) {
    // Cast to ChatMessage so template-used properties are typed; BufferMessage
    // uses [key: string]: unknown for extra fields (time, self, alt, userhost…).
    const m = list[i] as ChatMessage;
    const key = m.id ?? `live:${i}`;
    let hidden = false;

    // /clear filter (hard hide). Comes first so the divider, when emitted
    // below, lands above every other filter's surviving rows.
    if (clearedBeforeId > 0 && m.id != null && Number(m.id) <= clearedBeforeId) continue;

    // `none` tier (#666): drop every event row outright — including your own,
    // and including mode changes. Unconditional on purpose: a reader who asked
    // for no event noise on this device wants none of it, not
    // none-except-mine. Kicks, topic changes and invites sit outside
    // NOISE_TYPES and still render — see the warning there before treating that
    // as a principle. Placed with the other hard hides so the rows never
    // reach the ignore/highlight evaluation below, and so dividers anchor to
    // the first row the reader can actually see.
    if (hideAllEvents && isNoiseType(m.type)) continue;

    // A `usermode` row is state with no text, and drew as a blank line
    // (#1518). The server no longer stores them; the ones it already has
    // stay in history until retention ages them out.
    if (m.type === 'usermode') continue;

    // Render-time ignore filter (issue #301). Self-authored events are never
    // hidden. The matcher gets full event context so level/channel/pattern
    // rules apply. A NOHIGHLIGHT rule doesn't hide — it suppresses the row's
    // highlight tint (rowNohilight → rowClass), which also retro-applies to
    // backlog rows the server stamped before the rule existed. Removing a rule
    // re-runs this computed and hidden rows reappear without a backlog reload.
    let rowNohilight = false;
    if (!m.self && m.nick && networkId) {
      const verdict = ignores.evaluate(networkId, {
        nick: m.nick,
        userhost: m.userhost ?? null,
        target: bufTarget,
        // A deleted line is judged by what it said (#1593): one a pattern
        // rule hid while it stood must not come back as a placeholder that
        // opens onto the same words.
        text: m.text || redactions.get(m)?.text || '',
        type: m.type,
        isDm: bufIsDm,
      });
      if (verdict.hide) continue;
      rowNohilight = verdict.nohilight;
    }

    // Render-time highlight match (#349). The server stamps m.matched at insert
    // (drives notifications + the highlights feed). For the live tint we evaluate
    // against the *current* rules instead, so adding a rule lights matching rows
    // up AND removing/disabling one clears them — honoring -network/-channels/
    // -mask scope. Client evaluation is authoritative once the rule store has
    // loaded; until then we fall back to the server stamp.
    let rowHighlight = !!m.matched;
    // A reply to one of our lines is a highlight with no rule behind it (#993):
    // the live rule evaluation below can't see it, so it has to survive that.
    // The server's stamp, not replyTo.parent — the parent can be gone (retention)
    // or stored after the reply, and the stamp is what the badge and feed count.
    // …unless its sender listed who it is for and left us out.
    // (and we have not asked to hear every reply regardless: nick_always).
    const listed = Array.isArray(m.mentions);
    const nickAlways = settings.effective('notifications.highlight.nick_always') === true;
    const replyToSelf = !m.self && !!m.replyToSelf && (nickAlways || !(listed && !m.mentioned));
    if (highlights.loaded && !m.self && networkId) {
      rowHighlight =
        highlights.evaluate(networkId, {
          nick: m.nick,
          userhost: m.userhost ?? null,
          target: bufTarget,
          text: m.text ?? '',
          type: m.type,
          self: m.self,
          ...(listed ? { mentioned: !!m.mentioned } : {}),
          nickAlways,
        }) || replyToSelf;
    }

    // Parsed once and reused by the smart filter and the presence dividers
    // below — this is a string parse on every surviving row, so it should
    // happen exactly once.
    const mTimeMs = Date.parse(m.time ?? '') || 0;

    if (filterOn && m.nick && !m.self) {
      if (m.type === 'mode') {
        // A MODE row is judged on the nicks it acted ON, never on the nick that
        // sent it. The author of a mode line is nearly always ChanServ or an op
        // bot, and those never speak in the channel — key on the author and the
        // rung degenerates into "hide every mode change". weechat judges the
        // target (irc-mode.c, where the speaking-time test sits inside the
        // per-nick mode branch); halloy judges the author, and that looks like
        // a bug rather than a choice.
        //
        // The decision itself is shared (and unit-tested) rather than written
        // out here, because iOS has to reach the same verdict row for row.
        if (
          fMode &&
          smartHidesMode(m.modes, m.nick, ownNickLc, (nick) => spokeRecently(nick, mTimeMs))
        ) {
          hidden = true;
        }
      } else {
        const filterable =
          (m.type === 'join' && fJoin) ||
          // chghost rides the quit toggle rather than adding a fourth setting:
          // it's the same churn from the same silent lurkers (identifying to
          // services after a netsplit fires one per shared channel), which is
          // exactly what smart filtering exists to absorb. weechat ships a
          // dedicated smart_filter_chghost for the same reason (#591).
          ((m.type === 'part' || m.type === 'quit' || m.type === 'chghost') && fQuit) ||
          (m.type === 'nick' && fNick);
        if (filterable && !isOurs(m)) {
          const lastSpoke = lastSpokeOf(m.nick);
          const unmasked =
            m.type === 'join' &&
            unmaskMs > 0 &&
            lastSpoke != null &&
            lastSpoke > mTimeMs &&
            lastSpoke - mTimeMs <= unmaskMs;
          // Joins only: a mode is never revived by what its target says next.
          // weechat scopes smart_filter_join_unmask the same way.
          // ⚠ Judged by the OLD nick only. renameMember copies a speaker's entry to the new nick
          // rather than moving it, so the actor's own lines are still under the name the row
          // prints; asking the new nick too would credit them with whatever an earlier holder of
          // that nick said.
          if (!spokeRecently(m.nick, mTimeMs) && !unmasked) hidden = true;
        }
      }
    }

    if (hidden) continue;

    // Cleared divider sits at the very top of the visible region — above the
    // day-change marker so the user sees "cleared at …" before any date.
    if (!clearedInserted) {
      pushClearedDivider();
      clearedInserted = true;
    }

    // Day-change marker before the first visible row of each local day.
    const dayKey = formatDate(m.time ?? '');
    if (dayKey && dayKey !== lastDayKey) {
      out.push({ divider: 'date', dateStr: formatDayLabel(m.time ?? ''), key: `date:${dayKey}` });
      lastDayKey = dayKey;
    }

    if (!awayInserted && awaySinceMs != null && mTimeMs > awaySinceMs) {
      pushAwayDivider();
      awayInserted = true;
    }
    if (!backInserted && backAtMs != null && mTimeMs > backAtMs) {
      pushBackDivider();
      backInserted = true;
    }
    // Insert the unread divider before the first visible row with id past
    // the snapshot. Tolerates the exact-id row being filtered out: we just
    // pick the next surviving row past the boundary.
    if (!dividerInserted && m.id != null && Number(m.id) > dividerAfterId) {
      // Either way the held one is done: rows are in time order, and a
      // replayed line can put this boundary ahead of that one.
      if (heldIdx != null && heldIdx >= 0) out.splice(heldIdx, 1);
      heldIdx = null;
      out.push({ divider: 'unread', key: 'unread-divider', after: dividerAfterId });
      dividerInserted = true;
    } else if (heldIdx === -1 && m.id != null && Number(m.id) > heldAfterId) {
      heldIdx = out.length;
      out.push({ divider: 'unread', key: 'unread-divider', after: heldAfterId, held: true });
    }
    // Relay-bot re-attribution (#277). If this line's author is a nick the user
    // marked as a relay/bridge bot, parse its `[source] <nick> message` envelope
    // and display the embedded speaker as the author instead. Display-only: we
    // push a shallow clone so the stored row keeps the bot's nick/text (unmark
    // restores the raw view instantly). Coloring, author-continuation collapse,
    // and the body all key off the clone, so a relayed user gets their own
    // colour and consecutive lines from the same person collapse naturally.
    // Highlights/ignores ran above on the raw line — the bot's full text is a
    // superset of the embedded text, so a ping inside it still fires. Speech
    // and /me only (#1684), never a notice; a /me the bot spelled out in a
    // message (`[source] * nick waves`) is drawn as the action it relays.
    // A deleted line (#1013), read back that way or deleted while on screen.
    // Network lines only: the system buffer's rows have an id space of their
    // own.
    const redaction = networkId != null ? redactions.get(m) : undefined;
    let mDisplay = m;
    // What a deleted line said, as it would have been drawn (#1593).
    let deletedWords = redaction?.text;
    {
      // Chained bridges (#801) included — see relayBots.unwrap. A deleted
      // line read back has no text left on the row; its kept words say who a
      // relay was speaking for, as they did when it was live.
      const parsed = relayBots.unwrap(networkId, redaction ? { ...m, redaction } : m);
      if (parsed) {
        mDisplay = {
          ...m,
          ...(parsed.action ? { type: 'action' } : {}),
          nick: parsed.nick,
          text: parsed.text,
          relayBot: parsed.bot ?? m.nick,
          relaySource: parsed.source,
        };
        if (deletedWords != null) deletedWords = parsed.text;
      }
    }
    // A reply: its quote, and its text without the address the quote makes
    // redundant (useReplyQuote).
    // It shows its placeholder in place of its words, and the words under it
    // while the reader has it open.
    if (redaction) {
      mDisplay = { ...mDisplay, text: '', redaction };
      if (deletedWords != null && redactions.isRevealed(m.id)) {
        mDisplay.revealedText = deletedWords;
      }
    }
    let replyParent: ReplyParent | null = null;
    let replyContinued = false;
    if (m.replyTo) {
      const shown = replyQuote.shownReply(m.replyTo, mDisplay, networkId, bufTarget);
      replyParent = shown.parent;
      if (shown.text !== (mDisplay.text ?? '')) {
        // The text as said rides along for the copied log (#608), which has
        // no quote to carry the address.
        mDisplay = { ...mDisplay, text: shown.text, addressedText: mDisplay.text ?? '' };
      }
      // One quote for a split reply: obby and goguma tag every chunk of a long
      // one, where Lurker and halloy tag the first. Only while it reads as one
      // run of the same speaker's (collapseDisplay's author window; a relayed
      // speaker is theirs by bridge too): a divider, anyone else's line, or a
      // later reply to the same line, and the quote shows again.
      const prev = out[out.length - 1]?.m;
      // Non-negative, as collapseDisplay has it: a bouncer replay can stamp a
      // row older than the one above it, and that's a new reply, not more of it.
      const deltaMs = mTimeMs - (Date.parse(prev?.time ?? '') || 0);
      replyContinued =
        !!prev?.replyTo &&
        prev.replyTo.msgid === m.replyTo.msgid &&
        prev.type === m.type &&
        !!prev.self === !!m.self &&
        prev.relaySource === mDisplay.relaySource &&
        (prev.relayBot ?? '') === (mDisplay.relayBot ?? '') &&
        // A relayed author's name is the far platform's, not this network's.
        ((prev.nick ?? '').toLowerCase() === (mDisplay.nick ?? '').toLowerCase() ||
          (!mDisplay.relaySource && sameName(buffer.value?.networkId, prev.nick, mDisplay.nick))) &&
        deltaMs >= 0 &&
        deltaMs <= collapseAuthorsWindowMs.value;
    }
    if (mDisplay !== m) {
      const previous = displayByMessage.get(m);
      // Compare every copied field, not just the transformed body: edits to
      // metadata (time, reply context, reactions, etc.) must also reach the row.
      const keys = Object.keys(mDisplay) as (keyof ChatMessage)[];
      if (
        previous &&
        Object.keys(previous).length === keys.length &&
        keys.every((key) => Object.hasOwn(previous, key) && previous[key] === mDisplay[key])
      ) {
        mDisplay = previous;
      } else {
        displayByMessage.set(m, mDisplay);
      }
    } else {
      displayByMessage.delete(m);
    }
    out.push({
      m: mDisplay,
      alt: STRIPED_TYPES.has(m.type) && !!m.alt,
      key,
      nohilight: rowNohilight,
      highlight: rowHighlight,
      ...(m.replyTo ? { replyParent } : {}),
      ...(replyContinued ? { replyContinued } : {}),
    });
  }

  // Both presence timestamps newer than every loaded message → markers land
  // at the very end of the buffer (e.g. you went away after the most recent
  // message and nothing has arrived yet).
  if (!awayInserted) pushAwayDivider();
  if (!backInserted) pushBackDivider();
  // Every loaded row got filtered by /clear (or the buffer is empty) — drop
  // the divider at the end so the user still sees an undo affordance.
  if (!clearedInserted) pushClearedDivider();

  // Final pass: merge consecutive join/part/quit/nick/chghost rows into a single
  // summary row when consolidation is enabled. Dividers break runs (we want
  // the away/back/unread markers to land between events, not get swallowed
  // by a multi-event group). Recent speakers come from the same `speakers`
  // map nick completion uses, so the cap prefers nicks the reader knows.
  let final: RenderRow[] = out;
  if (consolidateEnabled.value) {
    const speakers = buf?.speakers ? Object.keys(buf.speakers) : [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    final = consolidateRows(out as any, {
      enabled: true,
      maxNames: consolidateMaxNames.value,
      recentSpeakers: speakers,
      isExpanded: isRunExpanded,
    }) as RenderRow[];
  }
  // Per-row display collapsing (nick + timestamp dedupe). Runs over the same
  // row shape consolidateRows emits and tags rows in place — the template
  // checks row.continuationAuthor / row.continuationTime to render empty
  // prefix/time cells (the columns stay aligned).
  if (effectiveCollapseAuthors.value || effectiveCollapseTimestamps.value) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    collapseDisplay(final as any, {
      collapseAuthors: effectiveCollapseAuthors.value,
      // Compact: every headed type folds into runs (#1180); the standard
      // layout folds plain messages only.
      collapseTypes: compactMode.value ? headedType : undefined,
      authorOf: (m) => headAuthor(m as ChatMessage | undefined),
      authorWindowMs: collapseAuthorsWindowMs.value,
      collapseTimestamps: effectiveCollapseTimestamps.value,
      formatTime: (iso) => time(iso),
    });
  }
  // A row that came out as it did the draw before is that draw's own object,
  // so its MessageRow has nothing new to draw (#1639).
  const kept = new Map<string | number, RenderRow>();
  // Read here and carried on its row: read by each row, opening a menu would
  // draw every one of them.
  const selectedId = selectedMessageId.value;
  for (let i = 0; i < final.length; i++) {
    const row = final[i];
    if (!row.m) continue;
    if (selectedId != null && row.m.id === selectedId) row.selected = true;
    const before = rowsBefore.get(row.key);
    if (before && sameRow(before, row)) final[i] = before;
    kept.set(row.key, final[i]);
  }
  rowsBefore = kept;
  return final;
});

// After every draw: a wider nick may have widened the column.
watch(renderRows, afterDraw, { flush: 'post' });
// Rows drawn can be rows moved, with no scroll to say so.
watch(renderRows, hoverAfterMove, { flush: 'post' });
onMounted(afterDraw);
// A font change draws no row, and a floor in the old font's pixels is wrong
// from that moment.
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
// Another way of writing the time: the widest it has been was in the old one.
// Flushed before the rows draw, so they are measured in the new one.
watch(tsFormat, () => {
  resetColumnFloors();
  void nextTick(afterDraw);
});
// New limits: the widest the column has been was under the old ones.
watch(
  () => [nickColumnMin.value, nickColumnMax.value],
  () => {
    resetColumnFloors();
    void nextTick(afterDraw);
  },
  { flush: 'post' },
);

// Tell the buffers store whether the unread divider is on screen
// (lib/unreadDivider): a live line keeps a boundary only when it is, and one
// past the read pointer can be hidden here (an ignored sender, a filtered
// join) with nothing visible under it. Unmounted, the list says
// nothing, and the store goes back to its own rule.
// The marker moved under a reader: a line landed for a new absence's marker,
// and the one held from before (buffers.pauseReading) gave way to it. Scrolled
// up, with the old marker above their view, the rows they were reading would
// rise by its height: the list turns the browser's own scroll anchoring off
// (see `overflow-anchor`). Hold the row at the top of the view where it is.
// Not at the tail, which follows the bottom, and not across a buffer switch,
// which lays the list out anew. And it is a marker nobody has seen: the
// visit's seen state starts over, now or when they are back.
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

// Not the one held from before an absence: the store asks about its own.
const drawsUnreadDivider = computed(() =>
  renderRows.value.some((r) => r.divider === 'unread' && !r.held),
);
watch(
  () => [networks.activeKey, drawsUnreadDivider.value] as const,
  ([key, on]) => {
    if (key) setUnreadDividerShown(key, on);
    // The held marker has given way. It does not come back if the row that
    // took it is hidden later (an ignore, a slice of history).
    if (on && buffer.value) buffer.value.dividerHeldId = null;
  },
  { immediate: true },
);
onBeforeUnmount(() => {
  if (networks.activeKey) setUnreadDividerShown(networks.activeKey, null);
});

// The origin-network name for a system-buffer line (#355), or null when the
// line is network-agnostic. Preferred source is the stable id, resolved to the
// network's *current* name at render time, so a rename (or the networks store
// loading after the log snapshot) updates the prefix live. Falls back to the
// `net:<name>` scope label — a snapshot of the name when the line was written —
// for older rows that predate the id and for a network that no longer exists,
// so existing lines still carry a label. null = network-agnostic, which
// prefixText renders as "System" (real server MOTD, type 'motd', is the `--`
// case — not this).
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

// What goes in column 2. For chat lines this is the nick (right-aligned);
// for system events it's a tiny indicator glyph (-->, <--, --, !!).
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
      // System-buffer log lines (#355). Tied to a network → that network's
      // current name; other app-level lines (away/back, server lifecycle,
      // node, …) → "System".
      return systemNetworkName(m) ?? 'System';
    default:
      // Every other event's mark (`-->`, `--`, `!!`, the E2E / CTCP / DCC tags)
      // is the one a text log writes too.
      return eventMark(m.type);
  }
}

// When the "Show user@host on join/part/quit/nick" setting is on, return the
// affected user's ` (user@host)` suffix (leading space + parens, ready to drop
// straight after the nick) for a presence event line — join, part, quit, nick
// (#322). Returns '' when the setting is off, the userhost is missing
// (pre-upgrade backlog rows, or an event with no prefix), or either half is
// absent — the server stores an empty ident/host when it lacks one
// (`nick!@host` / `nick!ident@`), and a half-mask like `(@host)` reads worse
// than nothing, so we only render when both pieces are present. The full
// formatting (leading space + parens) lives here so the presence-line templates
// share one source of truth and each call it once (only the matching branch
// renders per row); reuses parseUserHost so parsing matches the ignore flow
// exactly. On a chghost line this renders the OLD mask — the new one is the
// body of the message — which matches weechat's "nick (old) has changed host
// to new" shape.
function eventHostSuffix(m: ChatMessage | undefined): string {
  if (!showEventHost.value) return '';
  const { user, host } = parseUserHost(m?.userhost);
  if (!user || !host) return '';
  return ` (${user}@${host})`;
}

// The post-change mask on a chghost line (#591). Same rule eventHostSuffix
// applies above: a half-mask like `@host` reads worse than the host alone, so
// only join the two with an `@` when we actually have both halves. Mirrors the
// server's own mask construction in the CHGHOST handler.
function chghostMask(m: ChatMessage | undefined): string {
  const ident = m?.newIdent || '';
  const host = m?.newHost || '';
  return ident && host ? `${ident}@${host}` : host || ident;
}

// The joining user's services account, from extended-join (#508). Rendered
// between the nick and the host suffix, matching weechat's `[account]` shape
// (irssi and thelounge put it in the same slot). Unlike the nicklist, this
// surface needs no WHOX backfill to be consistent: a join line only exists for
// a join event, and extended-join always carries the account for exactly that
// event — so the value is either present or the network lacks the cap, never
// silently stale. Only a known account renders; a logged-out user (the `*`
// sentinel, stored as null) shows nothing, same as no data.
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
    // A warn-level encryption status line (a refused key, a send not made)
    // colors its tag like an error; info-level stays the calm color.
    'e2e-warn': m?.type === 'e2e' && m?.level === 'warn',
    // A warn-level CTCP line (e.g. "/ctcp: this network isn't connected") reads
    // as an error too; info-level stays muted (#263).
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
  // System-buffer lines tied to a network (#355) color the network name with
  // the same deterministic palette as nicks, so each network gets a stable,
  // distinguishable color. Network-agnostic "System" lines have no origin
  // network and keep the muted prefix styling (the .p-system class).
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

// True for any line type whose body is just `m.text` and should be split
// through the nick-coloring helper. Action lines render their author's nick
// at the start of the body, with `m.text` after.
function hasInlineText(m: ChatMessage | undefined): boolean {
  return m?.type === 'message' || m?.type === 'notice' || m?.type === 'action';
}

// Appends repaint the list, but unchanged bodies don't need another formatting,
// URL, emoji and nick pass (or a fresh segments prop for their child renderer).
// Each computed tracks text, membership, self nick, palette and emoji readiness,
// even after cache hits. Weak keys let evicted/replaced messages be collected;
// ids alone would collide across buffers and reuse stale reply/relay display text.
const segmentsByMessage = new WeakMap<ChatMessage, ComputedRef<RenderSegment[]>>();

// `+draft/mentions`: the nicks in a line that its sender listed are marked,
// so a name that pings reads differently from one that is only said.
function markMentions(m: ChatMessage, segments: RenderSegment[]): RenderSegment[] {
  if (!m.mentions?.length) return segments;
  const fold = folderFor(buffer.value?.networkId);
  const listed = new Set(m.mentions.map(fold));
  return segments.map((seg) =>
    (seg.color != null || seg.self) && listed.has(fold(seg.text)) ? { ...seg, mention: true } : seg,
  );
}
// The listed names a line does not say: shown ahead of it, `@name`.
function unspokenMentions(m: ChatMessage | undefined): string[] {
  if (!m?.mentions?.length) return [];
  const text = (m.text ?? '').toLowerCase();
  return m.mentions
    .map((name) => (name.startsWith('$') ? `@${name.slice(1)}` : name))
    .filter((name) => !text.includes(name.toLowerCase()))
    .map((name) => (name.startsWith('@') ? name : `@${name}`));
}

function textSegments(m: ChatMessage | undefined): RenderSegment[] {
  if (!m) return [];
  let segments = segmentsByMessage.get(m);
  if (!segments) {
    segments = computed(() => {
      // An action's body includes its author, unlike a plain message. Not a
      // relayed one's: the template draws that name (see relayedAction).
      const text = m.type === 'action' && !m.relayBot ? `${m.nick} ${m.text || ''}` : m.text || '';
      const split = nicks.splitText(
        text,
        nickSet.value,
        selfLower.value,
        buffer.value?.networkId,
      ) as RenderSegment[];
      return markMentions(m, split);
    });
    segmentsByMessage.set(m, segments);
  }
  return segments.value;
}

// A deleted line's words, split as a live line's are (nicks, links, colours).
// No previews and no attachments: it is read, not brought back.
// Cached per display clone, as textSegments is.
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

// Copying a stretch of the list copies it as a text log (#608): each row the
// selection touches, whole, as `[time] <nick> text` — see lib/copyLog. On the
// document, not the scroller: the composer keeps focus while the reader
// selects, and a copy is dispatched where the focus is.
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
  // A field's own selection is the field's to copy, whatever is still
  // highlighted in the list behind it.
  // A number or email field reports no selection at all (null), so a copy
  // from one is taken as its own.
  const field = e.target;
  if (
    (field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement) &&
    (field.selectionStart === null || field.selectionStart !== field.selectionEnd)
  ) {
    return;
  }
  // Wholly inside the list. Anything else (a select-all, a drag out into the
  // member list) stays the browser's. Firefox can hold a selection as several
  // ranges; the log runs from the first one's start to the last one's end.
  const range = selection.getRangeAt(0).cloneRange();
  const tail = selection.getRangeAt(selection.rangeCount - 1);
  range.setEnd(tail.endContainer, tail.endOffset);
  if (range.collapsed || !root.contains(range.commonAncestorContainer)) return;
  const rows = renderRows.value;
  const picked = rowsInSelection(root, range);
  // The page and the rows disagree on what is drawn: leave the copy alone
  // rather than write the wrong lines.
  if (picked.total !== rows.length) return;
  // Inside one cell the browser's text is the copy, less the line breaks a
  // triple-click hangs off it (trimBlankEdges). Taking the copy over leaves
  // only plain text on the clipboard, so it's untouched when there are none.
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

// A jump landing on an event a summary folded (#1430): open that run, so the
// line has a row to scroll to. False when no folded run holds the id.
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
  // The shared jump pipeline: scrolls to the line if it's loaded, else loads a
  // slice around it (detaching the buffer), as a search hit does.
  emitJumpIntent({
    kind: 'jump',
    networkId: buf.networkId,
    target: buf.target,
    messageId: parent.id,
  });
}

// Template helpers for consolidation row items — vue-tsc can't narrow
// NickEntry | RenameEntry based on g.kind, so we provide typed accessors.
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
  // A jump's slice is on its way, though an older page that was too has landed
  // and cleared the flag: another would be joined to rows it is not next to.
  if (buf.pendingHistoryToken != null) return;
  if (buf.target.startsWith(':server:')) return;
  const before = buf.oldestId ?? buf.messages[0]?.id;
  // Without an anchor id, the server interprets `before` as "latest" and
  // returns the most recent rows — which can include a live row we just got
  // via fan-out, defeating prependHistory's prepend semantics and creating a
  // visible duplicate. Wait until there's at least one message to anchor on.
  if (!before) return;
  // /clear boundary: in live view every row with id <= clearedBeforeId is
  // hidden by the render filter, so a page fetched past the boundary can
  // never add a VISIBLE row — but ensureViewportFilled's recursion can't see
  // that: the viewport never fills, so it vacuums the buffer's entire
  // history into memory one invisible page at a time, and "Show earlier
  // messages" then renders the whole pile (plus a link-preview mount per
  // URL) in one frame. Stop at the boundary; unclearing re-enables paging
  // through the normal scroll path. Detached views ignore the clear filter
  // (jump-to-message must land on its row), so they page freely.
  if (!ignoresClear(buf) && buf.clearedBeforeId > 0 && Number(before) <= buf.clearedBeforeId)
    return;
  buffers.setLoadingHistory(buf.networkId, buf.target, true);
  const sent = socketSend({
    type: 'history',
    networkId: buf.networkId,
    target: buf.target,
    before,
    limit: 100,
    countBy: historyCountBy(),
  });
  // No socket, no reply to clear the flag.
  if (!sent) buffers.setLoadingHistory(buf.networkId, buf.target, false);
}

// Detached-only downward pager. Fires when the user scrolls toward the
// bottom of a historical slice; the server's 'after' mode ships the next
// page of newer events, which appendHistory tacks onto the tail. While
// live, the bottom edge IS the live tail, so there's nothing to fetch
// (and hasMoreNewer is false anyway).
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
    countBy: historyCountBy(),
  });
  if (!sent) buffers.setLoadingHistory(buf.networkId, buf.target, false);
}

// The most rows to hold for a reader at the live tail. The ring alone can leave
// them less than a screen where joins fold; but where nothing else goes by, all
// of it is one line, and a full screen never comes.
const MAX_AT_TAIL = MAX_PER_BUFFER + 1500;

// Holding that many, the list doesn't ask for more by itself: the next live line
// would drop the page again. A reader who scrolls up is not at the tail, and
// gets it.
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
  // A jump's slice is on its way (requestMoreHistory): going back to the
  // present from the rows it is about to replace would take its place.
  if (buf.pendingHistoryToken != null) return;
  if (buf.target.startsWith(':server:')) return;
  if (buf.hasMoreNewer) {
    requestNewerHistory();
    return;
  }
  // Caught up: paged through to the bottom of the slice with nothing newer
  // server-side as of our last fetch. Auto-reattach so the buffer rejoins
  // live (also picks up anything that arrived during the detach via the
  // 'latest' refetch) and the StatusBar "Return to present" button
  // disappears without the user having to tap it.
  buffers.reattachToLive(buf.networkId, buf.target);
}

// Fetch more history if the buffer's content doesn't fill the viewport.
// On a tall window or after a buffer click, the initial backlog can be
// shorter than clientHeight — there's no overflow, so onScroll never
// fires, and the user can't reach the "top" to trigger a fetch through
// normal scrolling. Recursive: each prepend triggers another check, and
// fetching stops when we either have overflow or run out of history.
function ensureViewportFilled() {
  const el = scroller.value;
  if (!el) return;
  if (el.scrollHeight > el.clientHeight || tailIsFull()) return;
  requestMoreHistory();
}

// Debounce timer for maybeRequestHistory. Trackpad scroll inertia keeps
// firing scroll events after our prepend math sets scrollTop high; if we
// fired the request synchronously each time scrollTop dipped past 80, the
// inertia would carry past our set, the dip would be detected again, and
// another fetch would cascade. We wait until scroll stabilizes before
// deciding the user is genuinely at the top.
let pendingHistoryTimer: ReturnType<typeof setTimeout> | null = null;

// Last seen scroller clientHeight, used to detect resize-induced scroll
// events. When the scroller shrinks (input grows, keyboard slides up,
// window resizes), browsers can fire a synthetic scroll event from
// scrollTop clamping or scroll anchoring — and that event arrives BEFORE
// the ResizeObserver callback. If onScroll runs the normal stick-to-bottom
// math on those values (new clientHeight, old scrollTop), it crosses the
// 30px threshold and falsely marks the user as scrolled-up. We compare
// clientHeight against this and skip the user-scroll logic when it differs;
// the resize handler is responsible for the snap in that path.
// (Pattern from stackblitz-labs/use-stick-to-bottom — "Scroll events may
// come before a ResizeObserver event".)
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
    // Same debounce window also covers the downward pager so a fast scroll
    // through the slice can't fire both edges concurrently. The function
    // is a no-op for non-detached buffers.
    maybeRequestNewer();
  }, 150);
}

// Disengage stick-to-bottom synchronously on any upward wheel input.
// Without this, a live message can arrive between the user's wheel and the
// scroll event firing, the watcher resumes on nextTick before onScroll has
// run, and reads a stale stickToBottom=true — snapping the user back.
function onWheel(e: WheelEvent) {
  if (e.deltaY < 0) reachUp();
}

// The reader is going up: let go of the tail. With as many rows held as the tail
// may have, the list has stopped asking for older ones (tailIsFull), and may be
// too short for a scroll to ask, so this does.
function reachUp() {
  const el = scroller.value;
  if (el && el.scrollTop <= 80 && tailIsFull()) requestMoreHistory();
  stickToBottom.value = false;
  setStuckToBottom(false);
}

// The same for a finger pulling down on such a list. Not for any other touch: in
// a list too short to scroll, no scroll would put the reader back at the tail.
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

// Unclearing resets the buffer to the latest chat (the store trims the slice
// to the newest page) — land the viewport there too. Without this the scroll
// stays wherever the "Show earlier messages" button was, which after the trim
// is an arbitrary spot above the tail.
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

// Away/back markers are emitted from awayState, not from messages.value, so
// the messages-array watcher below doesn't see them. When the user flips
// state while pinned to the bottom, follow the new divider down — same
// behavior as sending a normal message.
watch([() => awayState.value?.since, () => awayState.value?.backAt], async (next, prev) => {
  if (next[0] === prev?.[0] && next[1] === prev?.[1]) return;
  if (!stickToBottom.value) return;
  await nextTick();
  scrollToBottom();
});

// Bump the "N new ↓" unread counter for a live append that landed below a
// scrolled-up reader — unless the new tail is from an ignored sender (they
// won't see it scroll into view, so "1 new ↓" pointing at nothing is
// confusing) or is an id-less ephemeral status echo (a /e2e line, the user's
// own command output), which shouldn't inflate the count.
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

// Re-pin the viewport so the row with `anchorId` keeps its on-screen position
// across the reflow this watcher tick triggers: capture its offsetTop BEFORE
// nextTick, restore scrollTop after. `useHeightFallback` decides what happens
// when the anchor row can't be measured after the reflow. A pure PREPEND only
// adds content above the viewport, so a scrollHeight-delta correction is a safe
// best-effort there. A CAP-EVICT also adds a row BELOW the viewport, so that
// same formula would over-scroll by the appended row's height — pass false and
// leave scrollTop untouched (at most one row of drift for that event, never a
// downward jump). Anchoring by element id keeps re-flow from changing column
// widths or differing message heights from drifting the math.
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
    // Only when the row moved. Writing scrollTop back unchanged is not
    // nothing: it stops a smooth scroll or a touch fling where it stands.
    if (anchorNew.offsetTop !== anchorOldTop) {
      el.scrollTop = anchorNew.offsetTop - (anchorOldTop! - oldScrollTop);
    }
  } else if (useHeightFallback) {
    el.scrollTop = el.scrollHeight - oldScrollHeight + oldScrollTop;
  }
}

// The RESIDUAL preview case, after priming moved resolution to message ingest (see
// composables/useLinkPreview): a reader scrolling fast enough to outrun the priming request
// renders a row before its preview is known, and the row grows when it lands.
//
// This used to fire on every scroll into history, because resolution was triggered BY
// rendering — and the compensation walked every row in the buffer reading offsetTop and
// offsetHeight, forcing a synchronous layout per row. That was QA's "the whole screen is
// trying to redraw". Priming makes the growth rare; this makes handling it cheap.
//
// `overflow-anchor: none` on the scroller (see the CSS) means the browser won't compensate on
// its own — the same deliberate choice that makes history prepends predictable.
//
// BOTH cases need handling, and the previous pass got this wrong. The reasoning then was that
// growth above the viewport "belongs to the prepend paths that already pin an anchor" — but a
// prepend's pin runs when the prepend lands, and the previews for that batch resolve a moment
// LATER. Nothing was covering the gap, which is exactly what QA hit: scroll up, history
// arrives, previews arrive, position lost.
//
// This watcher runs BEFORE the DOM updates (Vue's default 'pre' flush), which is what makes a
// correction possible at all: `pinAnchorRow` measures the anchor now, awaits the re-render, and
// puts it back where it was.
//
// The anchor is found with elementFromPoint — O(1). Scanning every row for the first visible
// one, as an earlier version did, read offsetTop/offsetHeight per row and forced a synchronous
// layout for each; that was QA's "the whole screen is trying to redraw".
/**
 * @param afterGrowth true when the growth has ALREADY happened (an image `load` event) rather
 *   than being about to happen (the pre-flush `previewRevision` watcher).
 *
 * ⚠ A post-growth call can only follow the bottom. `pinAnchorRow` works by measuring the
 * anchor, awaiting the re-render, and restoring — so if the row grew before we were told, it
 * measures the already-grown position and restores the same scrollTop it started from: a no-op
 * that reads like a fix. Only the pre-flush path can hold a scrolled-up reader still, which is
 * why server-provided dimensions matter — they move the growth into that path.
 */
async function repinAfterPreviewGrowth(afterGrowth = false) {
  const el = scroller.value;
  if (!el) return;
  // The foot of a slice of history is not the live tail: more is on its way
  // below it, and the growth may be down there.
  const following = stickToBottom.value && !buffer.value?.detached;
  if (afterGrowth && !following) return;
  if (following) {
    // A reader at the live tail wants to follow the growth down, same as a live append.
    await nextTick();
    scrollToBottom();
    return;
  }
  const anchorId = topVisibleMessageId(el);
  if (anchorId != null) await pinAnchorRow(el, anchorId, false);
}

/**
 * The id of the message row at the top of the viewport, in constant time.
 *
 * `elementFromPoint` asks the browser what it has already laid out rather than re-measuring
 * anything, so this costs the same whether the buffer holds ten rows or a thousand. A point
 * just inside the top edge lands on whatever the reader's eye is on; walking up to the nearest
 * `[data-msg-id]` turns it into the anchor `pinAnchorRow` wants.
 */
function topVisibleMessageId(el: HTMLElement): number | null {
  const box = el.getBoundingClientRect();
  const hit = document.elementFromPoint(box.left + box.width / 2, box.top + 2);
  // ⚠ `elementFromPoint` is DOCUMENT-global and knows nothing about this scroller. The media
  // viewer — which a filmstrip click opens — is `position: fixed; inset: 0` and a plain sibling
  // of the list, as is every AppModal overlay (search, bookmarks, highlights). With one open the
  // probe lands on the overlay, `closest()` finds no row, and the sibling walk below wanders
  // through the overlay's own subtree. Scoped here so an unrelated overlay can't decide where a
  // scrolled-up reader gets anchored.
  if (!hit || !el.contains(hit)) return null;

  const idOf = (node: Element | null): number | null => {
    const raw = (node as HTMLElement | null)?.dataset?.msgId;
    const id = Number(raw);
    return raw != null && Number.isFinite(id) && id > 0 ? id : null;
  };

  // The row under the top edge is often NOT a message: date/unread/away/cleared dividers carry
  // no `data-msg-id` at all, and a consolidated joins/parts block carries
  // `data-cons-first-id`/`-last-id` instead. Both are routine at the top of the viewport when
  // scrolling into history — which is precisely when this correction is needed — so returning
  // null there silently skipped the re-pin. Walk forward to the next real message instead.
  const direct = idOf(hit.closest('[data-msg-id]'));
  if (direct != null) return direct;

  // Walk FORWARD in document order from whatever is at the top edge, rather than measuring.
  //
  // ⚠ The obvious version — scanning every row for `offsetTop + offsetHeight > el.scrollTop` —
  // is wrong here: `offsetTop` is relative to the nearest POSITIONED ancestor, and
  // `.message-list` sets no `position`, so it carries the scroller's own document offset and the
  // comparison mixes coordinate spaces. It came out true for row 0 at any realistic scrollTop,
  // making the "fallback" reliably return the OLDEST row in the buffer. (The prepend code is
  // safe from this because it only ever uses offsetTop *differences*.)
  //
  // Walking siblings needs no measurement at all, is correct by construction, and costs a few
  // steps instead of a layout read per row.
  let node: Element | null = hit.closest('.line, .notice');
  if (!node) {
    // ⚠ The point landed in the CONTAINER itself, not in a row — routine in compact mode, where
    // `.line` carries a 10px top margin, so there is a real gap between rows to land in. The
    // previous fallback (`?? hit`, then `querySelector('[data-msg-id]')`) then searched the
    // whole list and returned its FIRST row: `pinAnchorRow` restored the identical scrollTop,
    // which is the "reliably anchors the oldest row" outcome the note below says was designed
    // out. Find the first row that is actually at or below the viewport top instead, comparing
    // client rects — the one coordinate space both sides of the comparison agree on.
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

// How much has to be drawn above or below the reader for rows past it to come
// and go unnoticed. In screens, not rows: a hundred folded joins draw one line.
const ROOM_SCREENS = 2;

// The newest row drawn from the top of the list to well below the screen: the
// store can drop every row after it. Newest by id, not by place: a line fetched
// after the fact is drawn by its time, above older ids (#1290). None when there
// isn't that much below.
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

// And the other way: the oldest row drawn from well above the screen down, so
// the store can drop every row before it. A folded run goes or stays whole.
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

// A newer page has landed and the reader is in place. Drop what is far above
// them, then see whether they are still at the foot of the list: a page that
// drew little or nothing leaves nowhere to scroll, and no scroll to ask again.
async function settleNewerPage(el: HTMLElement) {
  const buf = buffer.value;
  if (!buf?.detached) return;
  const keepFrom = oldestNearReader(el);
  if (keepFrom != null) {
    const key = networks.activeKey;
    buffers.releaseOldest(buf.networkId, buf.target, keepFrom);
    // Two: the rows watcher puts the scroll back after the first.
    await nextTick();
    await nextTick();
    if (networks.activeKey !== key) return;
  }
  // Still at the foot, they go on following it: the page can be the last one,
  // and what comes next is the present.
  if (el.scrollHeight - el.scrollTop - el.clientHeight < 30) {
    stickToBottom.value = true;
    setStuckToBottom(true);
  }
  maybeRequestNewer();
}

// What the list on screen says can go, until it is drawn again: a netsplit's
// worth of lines lands between two draws.
let nearReader: { oldest: number | null } | null = null;

// The store asks before the ring drops rows for a live line (lib/readerPlace).
// Rows well above the screen can go, for a reader at the live tail too: by count
// alone the ring left them less than a screen where joins fold, the pager asked
// for the rows back, and the next join dropped them again.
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

// ⚠ The re-prime-on-toggle watcher used to live here and could not work: Settings is a separate
// route, so opening it destroys this component and the watcher, and the remount never sees the
// flip. It now lives in useSocket, which outlives navigation — see `wirePreviewToggles`.

// Which lines unfurl (usePreviewBody).
const { previewBody } = usePreviewBody();

// Watch the messages array shape so we can react to:
//   - prepend (older history): pin the OLD first row's viewport position.
//   - replace (wholesale snapshot): snap to bottom.
//   - cap-evict while scrolled up: a live append at MAX_PER_BUFFER also
//     splices the oldest row off the FRONT, so pin the new first row's
//     viewport position the same way a prepend does (#448).
//   - live push: snap to bottom IF the user is already pinned there.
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
    // A live append that lands while the buffer is at MAX_PER_BUFFER evicts
    // the oldest row, so firstId shifts too — but the previous tail message
    // is still in the array. A wholesale re-snapshot also shifts both ends,
    // yet replaces that tail. Use the surviving tail to tell them apart, so a
    // capped buffer isn't misread as a re-snapshot (and force-scrolled to the
    // bottom) on every single message.
    // ID-less (ephemeral) rows — /e2e and other server command echoes surfaced
    // via publishEphemeral — carry `id === undefined`, so the id-presence test
    // can't anchor on them. Fall back to structural signals around them:
    //   • growth that isn't a prepend is an append — covers a new ephemeral tail
    //     AND a real message arriving right after an ephemeral one (the latter
    //     would otherwise match neither branch and fail to stick to bottom); and
    //   • a same-length cap-evict whose OLD tail was id-less is still an append,
    //     not a wholesale replace, so a reader scrolled up isn't yanked down.
    const oldTailPresent = oldLastId != null && stored.value.some((m) => m.id === oldLastId);
    const appended =
      (lastChanged && oldTailPresent) ||
      (grew && !firstChanged) ||
      (lastChanged && oldLastId == null && newLen >= prevLen);
    // A newer page has landed under a reader at the foot of a slice, so they are
    // not at the foot any more, and no scroll says so. Left as pinned, a link
    // preview landing in the page took them down past all of it. Not while the
    // present is what is on its way (returnToPresent): that they do follow.
    if (appended && buffer.value?.detached && buffer.value.pendingHistoryToken == null) {
      stickToBottom.value = false;
      setStuckToBottom(false);
    }
    // Pure prepend: anchor by element ID so re-flow from changing column
    // widths or differing message heights doesn't drift the math. With the
    // loading notice gone from the template, the OLD DOM and NEW DOM share
    // the same set of [data-msg-id] elements with stable identity above
    // and below the prepend boundary.
    if (firstChanged && !lastChanged && grew && oldFirstId != null) {
      // In the traditional layout, the row at the top of the view when there
      // is one: an older page can bring a nick that widens the nick column
      // (#1405), and the lines between the old first row and the reader's
      // rewrap with it.
      const anchorId = (compactMode.value ? null : topVisibleMessageId(el)) ?? oldFirstId;
      const key = networks.activeKey;
      await pinAnchorRow(el, anchorId, true);
      // Back in place, so it is known what they can see: past the ring, rows
      // go from the far end (#1711). Nothing on screen moves for it. Not for a
      // page that only filled the view of someone at the tail.
      const buf = buffer.value;
      if (buf && networks.activeKey === key && !stickToBottom.value) {
        const keepThrough = newestNearReader(el);
        if (keepThrough != null) buffers.releaseNewest(buf.networkId, buf.target, keepThrough);
      }
      // A shell's backlog lands as a prepend when its newest line is one the
      // shell already held.
      judgeUnread();
      ensureViewportFilled();
      // A newer page that left the list short of a screen gave way to this one
      // (one is asked for at a time), and nothing to scroll asks for it again.
      if (buffer.value?.detached && el.scrollHeight <= el.clientHeight) maybeRequestNewer();
      return;
    }
    // Not by the first row: a line fetched after the fact is drawn by its time
    // (#1290), and can stay first while the rows after it go.
    const dropped = firstChanged || newLen <= prevLen;
    // The store let go of rows far above the reader (settleNewerPage). They are
    // gone from above the screen and nothing else changed, so the list's own
    // height will do where every row on screen is folded and none is an anchor.
    if (!!buffer.value?.detached && newLen < prevLen && !lastChanged && oldLastId != null) {
      await pinAnchorRow(el, topVisibleMessageId(el) ?? -1, true);
      return;
    }
    // Wholesale replace (fresh backlog from a re-snapshot): both ends shifted
    // and the previous tail is gone — distinct from a cap-evicting append,
    // which shifts both ends but keeps the tail (see `appended` above).
    // "Filled from empty" counts too: the system-log snapshot landing in the
    // freshly-activated, still-empty system buffer on load (#355). The activeKey
    // watcher's scroll already ran while it was empty, and firstChanged/
    // lastChanged are gated on prevLen>0, so without this it never snaps down.
    const filledFromEmpty = prevLen === 0 && newLen > 0;
    const replaced = (firstChanged && lastChanged && !appended) || filledFromEmpty;
    const isDetached = !!buffer.value?.detached;
    // Cap-evict while scrolled up: the buffer was at MAX_PER_BUFFER, so this
    // live append also spliced the oldest row(s) off the FRONT (above the
    // viewport). That shrinks content above the read position; with
    // overflow-anchor disabled the browser won't compensate, so without this
    // the rows the user is reading drift upward one message-height per
    // arrival (#448). Anchor on the surviving new-front row and re-pin
    // scrollTop after the reflow. Only when NOT pinned to the bottom — a pinned
    // reader is scrolling along with the live tail, and the append branch below
    // already follows it down. useHeightFallback is false: unlike a prepend,
    // this event also adds a row below the viewport, so if the new-front row
    // isn't measurable (e.g. a history prepend landed in the same flush and put
    // an unseen row at the front), leave scrollTop alone rather than let the
    // prepend-style fallback over-scroll and jump the view.
    //
    // The detached downward pager is the same shape at a larger size (#1666):
    // a page of newer rows on a full ring evicts a page of older ones, and
    // unpinned that throws the reader a page ahead, onto the bottom edge,
    // where the pager fires again — all the way down to the live tail. Its
    // reader is pinned whatever stickToBottom says: the bottom of a slice is
    // not the live tail, and reaching it is what asks for the page.
    if (appended && dropped && (isDetached || !stickToBottom.value) && newFirstId != null) {
      // On the row at the top of the view, not the new front one: a nick that
      // widens the nick column (#1405) rewraps the lines between the two, and
      // only the nearer row accounts for those. And the new front row is often
      // one that draws no row of its own (a folded join, a hidden line), where
      // a miss costs all that went: a page's worth, or the hundreds a live line
      // can let go of at once.
      const top = topVisibleMessageId(el);
      // A folded run can put the row at the top of the view hundreds of rows
      // back, among the ones that went. So the anchor has to be a row that is
      // both kept and drawn.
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
    // An append while scrolled up adds a row below the viewport, and usually
    // that is all it does. But a nick wider than any drawn so far widens the
    // nick column (#1405), which rewraps the lines above the reader too, so
    // hold the row at the top of their view where it is. The modern layout
    // has no such column, and is left as it was.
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
        // Detached slice landed (loadAround response). The pendingScrollId
        // watcher will center the anchor row with scrollIntoView; don't
        // pre-empt that with a snap-to-bottom. Mark not-stuck so live state
        // doesn't try to pull us forward.
        stickToBottom.value = false;
        setStuckToBottom(false);
        ensureViewportFilled();
        return;
      }
      stickToBottom.value = true;
      resetScrollState();
      scrollToBottom();
      // The reset took the button down. A marker not yet seen is owed it
      // still, on these rows.
      if (!unreadSeen) unreadJudged = false;
      judgeUnread();
      openAtUnread();
      ensureViewportFilled();
      return;
    }
    // Live append (new message arrived) that did NOT evict from the front —
    // a cap-evict while scrolled up is handled by the anchored branch above
    // and returned early, and a cap-evict while pinned scrolls along here.
    // When the user is pinned, scroll along; otherwise content was added only
    // below the viewport, so the current scrollTop still points at the row
    // they were reading — just track the unread-below count so the status bar
    // can surface "[N new ↓]" (maybeBumpNewBelow skips ignored/ephemeral
    // tails so the badge never points at a row that won't scroll into view).
    //
    // Pager-driven appends (mode='after' response while detached) share this
    // shape — same `appended` test passes. We let them through without any
    // scroll adjustment for the same reason, and isDetached gates out the
    // bump since these aren't live events.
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

// Back on live with nothing new below: land on the live tail. The rows watcher
// does this only for a reply it reads as a wholesale replace, and a reader who
// paged down to the present already holds the tail (#1666): the reply then only
// changes rows above them, often dropping some, and the scroll was left
// wherever the browser's clamp put it — in Safari, a blank pane until the next
// scroll. A reply that does bring lines below the held tail is an append, and
// the rows watcher holds the reader's place and counts them. After that
// watcher has placed the scroll, as below.
watch(
  [() => !!buffer.value?.detached, () => stored.value[stored.value.length - 1]?.id],
  async ([detached, lastId], [wasDetached, oldLastId]) => {
    if (detached || !wasDetached) return;
    // Nor a reader who scrolled away while the reply was on its way. Measured
    // now, before the reply's rows are drawn, at the pager's own reach.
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

// The backlog is in, whatever shape it landed in: the rows watcher judges the
// marker on its usual exits, and this catches the ones it leaves early (a
// reader scrolled up meanwhile) or does not run for at all (a backlog that is
// the very rows the shell held). After that watcher has placed the scroll.
watch(unhydrated, async (now, was) => {
  if (now || !was) return;
  await nextTick();
  await nextTick();
  judgeUnread();
  openAtUnread();
});

// A message of ours began to wait: follow it down, as a live row is followed.
watch(
  () => pendingRows.value.length,
  async (now, was) => {
    if (now <= was || !stickToBottom.value) return;
    await nextTick();
    scrollToBottom();
  },
);

// immediate: true handles the mobile case where MessageList is v-if'd out
// until the user taps a buffer — by the time we mount, activeKey is already
// set, so a plain (lazy) watcher would never see it change. The first
// nextTick after setup resolves after the initial render, so scroller.value
// is populated by the time scrollToBottom runs.
watch(
  () => networks.activeKey,
  async () => {
    // Another buffer, another set of nicks: its columns start from nothing.
    resetColumnFloors();
    // And other rows: the ones in use were the old buffer's.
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
    // Mounted again on a buffer left scrolled back past the ring (the phone's
    // member screen, Settings): the list opens at the bottom, and the bottom
    // of that slice is nowhere in particular. Go to the present.
    const left = buffer.value;
    if (left?.pagedAway && left.networkId != null) {
      buffers.returnToPresent(left.networkId, left.target);
    }
    await nextTick();
    scrollToBottom();
    seedUnreadSeen();
    // Before the viewport is filled: a page on its way is a reason not to.
    openAtUnread();
    ensureViewportFilled();
  },
  { immediate: true },
);

// Layout toggle reflows every row's height (3-col grid ↔ stacked head+body).
// scrollTop becomes meaningless across the swap; re-snap if the user was
// pinned, otherwise leave them where they are (their reading position is
// approximately preserved by the surrounding content).
watch(compactMode, async () => {
  await nextTick();
  if (stickToBottom.value) scrollToBottom();
});

// StatusBar's "Return to present ↓" click increments scrollToBottomToken.
// Watching the token (rather than wiring a callback) keeps the composable
// stateless and avoids leaking refs to MessageList's DOM out of the component.
watch(scrollToBottomToken, async () => {
  lastHold++; // a jump still centring its line lets go of it
  await nextTick();
  stickToBottom.value = true;
  setStuckToBottom(true);
  scrollToBottom();
});

// Center the (single) unread divider element, marking not-stuck first so a
// live message can't yank us back to the tail mid-read. The observer flips
// unreadSeen once the divider lands in view, retiring the button.
function scrollDividerIntoView() {
  const target = scroller.value?.querySelector('.unread-divider');
  if (!target) return;
  stickToBottom.value = false;
  setStuckToBottom(false);
  // There at once, and kept there while the rows above it settle, as a jump to
  // a message is. Not a glide: anything that holds the reader's place writes
  // scrollTop (a link preview landing, an older page), and that stops a glide
  // wherever it had got to, well short of the marker.
  target.scrollIntoView({ block: 'center', behavior: 'instant' });
  // The observer has nothing to say when the stand-in was in view before: in
  // view then, in view now.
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

// chat.open_at_unread (#1692): a buffer opens at its unread marker, which is
// the "Jump to unread" button pressed for them, once a visit. Asked at entry,
// when a backlog lands, when the settings load and when someone comes back to
// the client, and settled (on the buffer: the list remounts within a visit)
// the first time someone is here and the buffer has its rows. A marker that
// turns up later in the visit is the button's.
function openAtUnread(): void {
  const buf = buffer.value;
  if (!buf || buf.openedAtUnread || !settings.loaded) return;
  if (!isAttended() || unhydrated() || !buf.messages.length) return;
  // The marker is older than the rows held, so the jump fetches a slice
  // around it, and cannot while a page is on its way: ask again when it is in.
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

// StatusBar's "Jump to unread" click increments scrollToUnreadToken.
//
// The divider only sits at the real read/unread seam when some loaded row is
// at or below the boundary (dividerAfterId). In a large backlog every loaded
// row is newer than the boundary, so renderRows pins the divider to the TOP
// of the slice instead — scrolling to that fiction lands at scrollTop≈0, trips
// the history pager, and stalls before reaching the seam (issue #216). In that
// case fetch a slice centered on the boundary first — the same loadAround path
// jump-to-message uses — then center the real divider once it lands.
//
// With an older page on its way too: scrolling up to look for the marker asks
// for one, so that is a usual time to press it. Its reply comes first, and the
// slice then replaces every row.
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
  // Opening at the marker (openAtUnread) with a page already on its way: not
  // something they asked for, so it can wait. Asked again when that page is in.
  if (opening && buf.loadingHistory) {
    buf.openedAtUnread = false;
    return;
  }
  stickToBottom.value = false;
  setStuckToBottom(false);
  const wantKey = networks.activeKey;
  const wantPending = props.pendingScrollId;
  // The marker is a place: its line may be gone to retention, and then it is
  // the oldest unread line left that is wanted.
  const token = buffers.loadAround(buf.networkId, buf.target, dividerAfterId, { nearest: true });
  // Offline: nothing will land to drive the scroll, so centre the top-pinned
  // divider, and the click still has a visible effect.
  if (token == null) {
    scrollDividerIntoView();
    return;
  }
  // Our token, not loadingHistory: that is also cleared by a page that was
  // already on its way (as in useJumpToMessage). Only our slice clears the
  // token, and a newer request (another jump, the way back to the present)
  // puts its own there: the list is that one's then.
  const stop = watch(
    () => buf.pendingHistoryToken,
    async (pending) => {
      if (pending === token) return;
      stop();
      if (pending != null) return;
      await nextTick();
      // Not if they switched buffers while the slice was in flight (the
      // scroller belongs to another one now), or went to a message held here.
      if (networks.activeKey !== wantKey || props.pendingScrollId !== wantPending) return;
      scrollDividerIntoView();
    },
  );
});

// Anything that shrinks MessageList's clientHeight (iOS soft keyboard sliding
// up and scrolling the page; the message-input textarea auto-growing past one
// row; the desktop window resizing) shrinks the visible window from the bottom
// without moving scrollTop — so a user pinned to the latest message ends up
// with the tail of the conversation hidden behind whatever just grew.
// ResizeObserver fires after layout settles, so scrollHeight is current; the
// snap is done synchronously here so any scroll event the snap triggers is
// observed against the freshly-updated lastClientHeight (i.e. classified as
// not-a-user-scroll). Pairs with the resize-induced-scroll guard in onScroll.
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

// Report which buffer's messages are on screen so toast suppression can tell
// "looking at this buffer" apart from networks.activeKey's looser "last-opened
// buffer" (see useHighlightNotifier.viewing). This component mounts
// only while a buffer's messages are actually rendered, so its lifecycle is
// the signal: follow activeKey while mounted, clear on unmount (Settings
// route, mobile list/members screen, system console).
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
        // Honor a "was visible" entry anywhere in the batch: a visible→hidden
        // pair can land together when new messages shove the marker off the top
        // in the same frame, and taking only the last entry would drop the
        // "seen" half and wrongly keep the button alive (#246). Fall back to
        // the latest position when nothing in the batch was intersecting.
        const entry = entries.find((e) => e.isIntersecting) ?? entries[entries.length - 1];
        if (entry) evaluateUnread(entry);
      },
      { root: scroller.value, threshold: 0 },
    );
    // The divider may already be mounted (immediate activeKey render) before
    // the observer exists — pick it up now if so.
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

// PageUp/PageDown shortcut handler: scroll the message list by ~90% of the
// viewport in either direction. Less than 100% leaves a row of overlap so the
// user keeps their place across the page boundary (same trick browsers use
// for their own PgUp/PgDn). Marks not-stuck on upward paging so a live
// message arriving mid-read doesn't yank the viewport back to the bottom;
// downward paging that reaches the tail re-engages stick-to-bottom via the
// normal onScroll path.
function scrollByPage(direction: number) {
  const el = scroller.value;
  if (!el) return;
  const delta = Math.max(el.clientHeight - 40, 80) * (direction < 0 ? -1 : 1);
  if (direction < 0) reachUp();
  el.scrollBy({ top: delta, behavior: 'smooth' });
}

defineExpose({ scrollByPage });

// Budget (in animation frames, ~1s at 60fps) for the target row to mount before
// we give up. On a cold-start deep link or a large around-slice the row often
// isn't painted on the first tick; a single querySelector would silently abandon
// the jump, which is the main reason a *delivered* jump fails to scroll on mobile.
const SCROLL_RETRY_FRAMES = 60;

// How long to keep the jump target centred after the first scroll.
//
// Landing on the row isn't enough. A jump renders a whole slice at once, and
// this pane deliberately disables browser scroll anchoring (see overflow-anchor
// below — it picks bad anchors when older history prepends). So as images and
// wrapped text ABOVE the target finish resolving, everything below shifts down
// while scrollTop stays put, and the row the user asked for drifts off screen.
// Re-centre while that settles.
//
// Measured on device, not assumed: a jump into a 1870-event slice took 74
// corrections before it stopped moving. A smaller slice took none — which is
// why the drift only showed up sometimes, and why it can't be reasoned away.
const SCROLL_HOLD_MS = 1200;
// Don't fight sub-pixel noise, do fix a row that has moved meaningfully.
const SCROLL_DRIFT_PX = 8;

// One at a time: the newest jump's, or two would pull the list between them.
let lastHold = 0;

function holdCentred(el: HTMLElement, still: () => boolean, find: () => HTMLElement | null): void {
  const hold = ++lastHold;
  const until = performance.now() + SCROLL_HOLD_MS;
  let released = false;
  // The moment the user takes over, stop — being dragged back to a row you're
  // scrolling away from is worse than the drift. Keyboard and pointer count as
  // taking over too: this same component binds PageUp/PageDown to scroll, and a
  // scrollbar drag is a mousedown, so listening for touch and wheel alone would
  // fight all of them for over a second.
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

  // Cached across frames: rows are keyed, so the node only changes when a
  // re-render actually replaces it — which isConnected detects. Without the
  // cache every frame of the hold pays an attribute-selector scan over the
  // whole slice even when nothing is drifting (the common case).
  let node: HTMLElement | null = find();
  // The list's height when it last had no more room to centre in.
  let stuckAt = -1;
  const tick = () => {
    // el.isConnected: the scroller can be unmounted mid-hold (buffer switch,
    // screen change) — stop instead of measuring detached rects to deadline.
    if (released || hold !== lastHold || !still() || !el.isConnected) return finish();
    if (!node || !node.isConnected) node = find();
    if (node) {
      const rect = node.getBoundingClientRect();
      const box = el.getBoundingClientRect();
      const drift = rect.top + rect.height / 2 - (box.top + box.height / 2);
      if (Math.abs(drift) > SCROLL_DRIFT_PX) {
        // Don't push once the scroller stops moving. A target within half a
        // viewport of either end of the slice can't BE centred — scrollTop
        // clamps — so the drift check stays true and this would force a
        // style+layout pass every frame for the full hold, on exactly the large
        // slices that motivated it. Jumping to the oldest or newest message in
        // a buffer hits this every time. Until the list changes height: on a
        // tall screen a slice of folded joins is short, the pages that fill it
        // come in above the target, and left alone it slid to the foot.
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
      // A newer jump superseded this one — abandon the stale retry loop.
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
      // 'auto', not 'smooth': a jump is a teleport, and an animated scroll over
      // a slice this size is both meaningless and fragile — it races the layout
      // settling below and loses.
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
/* WeeChat-style 3-column layout: time | nick | body, with column 2 sized to
   the widest nick drawn. Each .line is a grid of its own with the same two
   floors under its first columns (see .line), so the columns line up across
   every message in the pane.

   Gaps come from per-cell padding (column-gap is 0) so we can put a thin
   vertical separator centered between the nick and body columns. */
.message-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  /* Disable browser scroll anchoring — when older history prepends with the
     loading-notice transition, the browser is unreliable about picking a
     stable anchor element (especially near the top of the buffer where
     there are few elements to choose from), and we end up with scrollTop
     near zero, which re-triggers maybeRequestHistory and cascades. The
     prepend watcher in <script setup> handles position preservation
     manually with a known-stable anchor (the OLD first message). */
  overflow-anchor: none;
  /* The side margin is each ROW's padding, not the list's, so a row's hover
     and highlight backgrounds paint edge to edge. */
  padding: var(--space-2) 0;
  display: grid;
  /* One column: each row is a grid of its own (see .line). */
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
  /* time | nick | text. The nick column fits the widest nick drawn (#1405),
     so the widest sits one character from the time. --nick-col-floor is the
     widest it has been while this buffer is open (measureColumns): it grows
     and never shrinks, so lines are not rewrapped as nicks come and go.
     --nick-col-min is the reader's own floor under it
     (look.message.traditional.nick_column_min). --time-col-floor is the
     same for the time.
     ⚠ Not `subgrid`, which is what this was: every row's columns line up
     because every row has the same two floors, and a row wider than them
     raises them. Safari lays every subgrid row out again for each row added
     (#1639). */
  grid-template-columns:
    minmax(var(--time-col-floor, 0px), max-content)
    minmax(max(var(--nick-col-floor, 0px), var(--nick-col-min, 0px)), max-content)
    minmax(0, 1fr);
  align-items: baseline;
  position: relative;
  padding-inline: var(--space-6);
}
/* Alt-row striping is a standard-mode helper for telling adjacent same-type
   rows apart in a dense column. In compact mode, message groups already
   visually separate via the head/gap rhythm, so striping individual lines
   inside a group fights the grouping signal — drop it. */
.message-list:not(.compact) .line.alt {
  background: var(--alt-bg);
  color: var(--alt-fg);
}
.line:hover {
  background: var(--bg-soft);
}
/* Ours, and not sent yet: held in the network's send queue (#1326). */
.line.pending {
  opacity: 0.5;
}
/* The row whose tap-opened action menu is open (touch). Same background as
   hover, but authored without `:hover` so it survives the build's hover gating
   (#115) and shows on touch — where there's no hover, this is the only cue for
   which message the menu targets (#392). */
.line.selected {
  background: var(--bg-soft);
}
/* Override only the alt-row background on hover/selected — not its text color.
   The `.line.alt` selector outweighs `.line:hover` / `.line.selected`, so the
   background needs restating here, but the alt foreground (--alt-fg) stays put:
   it's a background-only cue and shouldn't shift the text color. */
.message-list:not(.compact) .line.alt:hover,
.message-list:not(.compact) .line.alt.selected {
  background: var(--bg-soft);
}

/* Hover-revealed action bar on eligible rows (issue #117). A small floating
   toolbar — same card treatment as the toast stack (bg + border + drop
   shadow) — anchored to the top-right of the line, floating just above it so
   the bar barely overlaps the top edge instead of covering the message text.
   Only the row in use has one at all (see hoverRowId in the script):
   nothing here hides or reveals it. Desktop only: a device with no hover
   draws none. Where there is no bar (touch, or toggled off on desktop with
   look.message.hover_actions), the same actions are reached by
   clicking/tapping a message — see onMessageRowClick. A right-click opens them
   with or without the bar (onMessageRowContextMenu). */
.row-actions {
  position: absolute;
  /* Sit the bar fully above the row, then nudge down a few px so its bottom
     edge just clips the top of the line — anchors it to its own row without
     obscuring the text. */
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

/* Matched highlight (rule fired): warm background tint. Sits above .alt so
   striping doesn't drown it out. DMs are NOT styled here — they get their
   own buffer + unread badge already. */
/* ⚠ A link-preview card inside a highlighted row is DELIBERATELY the ordinary neutral panel.
   These rules used to re-tint it — `--embed-bg` overridden to a warm mix, one step further into
   the highlight than the row, on the reasoning that a grey panel "reads as a foreign object
   dropped onto the tint". Removed on looking at it again: the tint is a property of the ROW, and
   a card that restates it makes the highlight louder rather than clearer, which is not the
   distinction highlights exist to draw. A neutral card on a warm row reads as what it is — an
   attachment to a message that happens to be highlighted.
   ⚠ Recorded rather than deleted because the override is easy to re-derive and was tried twice:
   the numbers were `--warn 18%/24% over --bg` against row tints of 12%/18%, and they moved with
   the neutral panel's own contrast in main.css. Two dials, independent in the code, that had to
   be kept in step by hand — which is itself part of why one dial is better. */
/* --highlight-bg is look.color.message.highlight_bg, unset while that is
   empty (the default), which leaves the two built-in tints. A colour set
   there is the row's background as given, alternating row or not. */
.line.highlight {
  background: var(--highlight-bg, color-mix(in srgb, var(--warn) 12%, transparent));
}
.message-list:not(.compact) .line.highlight.alt {
  background: var(--highlight-bg, color-mix(in srgb, var(--warn) 18%, transparent));
}
/* The text of a line that mentions you (look.color.message.highlight_fg),
   unset by default. Not an event line's text, which has a colour of its own,
   and not your own, which cannot mention you. This rule outranks the one for
   an action's or a notice's text, so with no mention colour set it has to
   hand back theirs (--event) before falling to the row's. */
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
/* A maximum nick column (look.message.traditional.nick_column_max): a cell's
   nick longer than that many characters is cut one short of it and a `+`
   takes the last, so a cut cell is exactly the maximum wide and keeps its
   padding. The `+` is a character in the line, not a decoration over it.
   Which cells were cut is layout's to say (markClippedNicks). Scoped to
   .nick-max so a reader with no maximum gets none of this. */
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
/* ── Event lines ──
   A theme may give each kind of event line a colour (look.color.event.*).
   Every one of those settings is empty by default, which leaves its custom
   property unset, and an unset property in `--event` makes --event itself
   invalid, so each `var(--event, …)` below takes its fallback: the built-in
   colour that rule always had. Set, the one colour paints the marker and the
   text. A row's type is on the row (`type-join`), so the property is given
   there and read by the marker and body inside it. */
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
/* An action's and a notice's text is ordinary message text until a theme says
   otherwise. `:not(.own)` leaves your own lines to look.color.message.self_fg,
   whose rule is less specific than this one. */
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
/* Encryption status tag (FiSH): the calm lock-green for info, error-red when
   a line is a warning (a refused key, a send not made). */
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
/* CTCP request/reply/echo status (#263): informational, so muted like motd. */
.prefix.p-ctcp,
.prefix.p-cons {
  color: var(--event, var(--fg-muted));
}
/* …except a warn-level CTCP line (failed send) colors its tag like an error. */
.prefix.p-ctcp.ctcp-warn {
  color: var(--bad);
}
/* "System" lines (#355) read as the full-strength foreground, not muted — the
   app speaking in its own voice. A network-tied system line overrides this with
   its hashed network color inline (prefixStyle). */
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
/* Relay-bot origin tag (#277): the bracketed [source] before the re-attributed
   text — mirrors how the bot framed the line, so it reads as provenance rather
   than part of the message. Muted, no glyph; font size stays uniform per house
   style. */
.relay-via,
.status-to {
  color: var(--fg-muted);
  margin-right: 1ch;
  white-space: nowrap;
}
/* `+draft/mentions`: a name the line pings without saying it. */
.mention-tag {
  color: var(--accent);
  margin-right: 1ch;
  white-space: nowrap;
}
/* Compact: the source sits in the head beside the nick instead (see the
   template); it qualifies the name, so it reads as part of the name line.
   A bridge can hand over any length of source, so on a narrow head it gives
   way before the nick does (shrinks twice as readily, then ellipsis). How far
   it can shrink is set per label in the template (relaySourceFloor): a fixed
   floor here would pad a label shorter than it. */
.message-list.compact .line > .head .relay-source {
  color: var(--fg-muted);
  flex-shrink: 2;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* Vertical separator between the nick and body columns. Drawn from .body
   so it stretches the full height of the body cell — including wrapped
   lines — rather than just the nick's single-line box. */
.body::before {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  width: 1px;
  background: var(--border);
}
/* ⚠⚠ A body that is nothing but its attachments — every URL in it hidden because the pictures
   are on screen instead. It has NO line box, and `align-items: baseline` on `.line` then has
   nothing to align to, so it falls back to whatever the attachment block exposes as a baseline:
   the bottom margin edge of a lone image, the title of a card, the first row of a mosaic. The
   nick and timestamp appear at the foot of the image, or halfway down it, seemingly at random —
   the shape of the attachment decides.

   `start` is correct rather than merely different HERE, and only here: with no text to sit on a
   shared baseline with, the nick belongs level with the top of the thing it introduces. Every
   other row keeps `baseline`, which is doing real work whenever a body's first line carries
   something taller than its text (a spoiler box, an emoji glyph).

   ⚠ Scoped with `:has()` rather than a class on `.line`, because the component that KNOWS the
   text is gone is MessageBody, which renders inside `.body` and cannot reach the row. Matching
   on the marker it sets is what keeps the two in step — an element-position selector could not,
   since plain text renders as text NODES and `.attachments` is `:first-child` either way. */
.line:has(> .body > .attachments.body-only) {
  align-items: start;
}
/* ⚠⚠ The companion rule — "no text above it, so no top margin" — CANNOT live here, and the
   version that did was dead CSS for two commits. Scoped styles append this component's attribute
   to the last compound, giving `.body > .attachments.body-only[data-v-list]`, and `.attachments`
   never carries that attribute: it is MessageAttachments' root, reached through MessageBody,
   which is a MULTI-ROOT FRAGMENT — Vue only propagates a parent's scope id onto a child whose
   root IS the subtree, which a fragment child never is. Verified by rendering the real hierarchy
   and reading the attributes off the element: exactly one, MessageAttachments' own.
   It lives in MessageAttachments.vue now, where `.attachments` is the component's own root.
   ⚠ The `:has()` rule above is unaffected, and the difference is worth knowing: the plugin does
   NOT rewrite inside `:has()`, so it compiles to `.line[data-v-list]:has(> .body > …)` and the
   attribute lands on `.line`, which this component does own. Checked with `compileStyle` rather
   than assumed — had it rewritten the argument too, the nick-alignment fix would have been dead
   as well and nothing would have said so. */
.body.meta-body {
  color: var(--event, var(--fg-muted));
  font-style: italic;
}
/* A deleted line's placeholder (#1013): muted and italic, like a quote of
   something that isn't there. */
.body .deleted {
  color: var(--fg-muted);
  font-style: italic;
}
/* What a deleted line said, opened by the reader (#1593): under the
   placeholder, dim, so it never reads as a line still standing. */
.body .deleted-words {
  display: block;
  color: var(--fg-muted);
}
/* Its chevron, as dim as the placeholder it follows (a run's summary is dim
   already; a message body is not). */
.body .deleted + .cons-toggle {
  color: var(--fg-muted);
}
.body .deleted + .cons-toggle:hover {
  color: var(--accent);
}
/* Your own messages in the colour you set for them (#1268), or the row's
   when you set none. Explicit mIRC colours, nicks and links keep theirs. */
.body.own {
  color: var(--self-fg, inherit);
}
.body.italic {
  font-style: italic;
}
/* .msg-link styling lives in src/assets/main.css (shared with the topic bar). */

/* Mobile + standard layout: phone widths can't spare the time column or a
   floor under the nick column. We drop the time column entirely and let the
   nick column collapse to the widest currently-visible nick. Scoped to
   :not(.compact) because compact mode handles narrow viewports natively via
   its head-line layout, and the bare `.time { display: none }` would
   otherwise hide the time inside compact's head element. */
@media (max-width: 768px) {
  /* ⚠ Not reached today: at this width the list is always compact
     (useViewport's isMobile is this same query). Kept as the fallback it
     was. */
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

/* Compact layout (look.message.layout = modern, or any layout on mobile):
   IRCCloud-style two-column row — content on the left, timestamp on the
   right — with messages getting a head line (nick, time at the right)
   above. Only the
   outer scroller and per-line layout change; the scroll/history machinery
   is untouched. */
.message-list.compact {
  /* Single content column: the rows' three aligned columns go away. */
  grid-template-columns: minmax(0, 1fr);
  /* Density is the user's (#1186): useTheme writes these three from
     look.message.modern.* — the line height here, the group gap and the
     body indent below. */
  line-height: var(--modern-line-height);
}
.message-list.compact .line {
  /* Per-row grid: head spans every column above the body row; body row
     is [prefix? body time]. Message rows carry their time in the head (or,
     on continuations, none), so their time track is empty; event rows
     carry theirs in the time track. When .head is absent (continuation
     messages, non-message rows) the head track collapses to 0. When
     line-level .prefix is absent (compact message body/continuation rows)
     the prefix column collapses to 0 and body takes the remaining width. */
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  grid-template-areas:
    'head   head head'
    'prefix body time';
  align-items: baseline;
  column-gap: 0.75ch;
  row-gap: 0;
  padding: var(--space-1) var(--space-4);
  /* Group separator: every non-continuation line marks the start of a new
     visual cluster (message head, action, notice, system event,
     consolidation summary). Transparent (not padding) so adjacent hover
     backgrounds don't touch across the gap. Adjacent siblings collapse
     vertical margins, so back-to-back clusters get one gap, not two. */
  margin-top: var(--modern-group-gap);
}
/* Continuation message rows render only body + time — no head, no cluster
   start — and should sit tight under the previous line. */
.message-list.compact .line.cont-author {
  margin-top: 0;
}
/* Client-side dividers (unread/away/back/date) also mark a cluster boundary,
   so give them the same top gap as .line in compact mode, and the same side
   padding. */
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
/* Inside the head we want the nick at the left edge — undo the standard
   prefix rules (justify-self: end / padding-right: 1ch) that the 3-col
   grid relies on. A nick too long for a phone's width truncates rather
   than pushing the time off the edge. */
.message-list.compact .line > .head .prefix {
  justify-self: auto;
  padding-right: 0;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
/* The head's time sits right after the nick, as Slack and Discord place
   it; nothing in the compact layout sits at the right edge. */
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
/* A message row has no line-level prefix, so its body sits in the second
   track behind an empty first one, and the grid's column gap would indent it
   by three quarters of a character. Span both tracks instead and indent by
   the setting (#1186): 0 puts the text flush under the nick. Event rows keep
   their prefix and its gap. */
.message-list.compact .line > .head ~ .body,
.message-list.compact .line.cont-author > .body {
  grid-column: 1 / 3;
  padding-left: var(--modern-indent);
}
.message-list.compact .line > .time {
  /* The right-edge time track goes unused: an event row's time follows its
     text instead (.time.trailing), and a head's follows the nick. */
  display: none;
}
.message-list.compact .time.trailing {
  color: var(--time-fg);
  padding-left: 0.75ch;
  white-space: nowrap;
}
/* The vertical separator between nick and body columns belongs to the
   3-column standard layout — drop it in compact mode. */
.message-list.compact .line > .body::before {
  display: none;
}
/* Avatars (#607): a gutter on the left of EVERY compact row — continuation
   rows and event rows too, so bodies stay on one edge — with the tile drawn
   on a run's first row. Absolute so the row's grid is untouched.
   The size is in em (one font size everywhere), smaller on a phone where
   compact is the default and width is scarce. A hairline down the gutter's
   right edge makes it read as a panel beside the text, continuous through
   the row gaps: painted on the scroller, repeating down the scrolled content
   (background-attachment: local), at the row's own left padding plus the
   tile and a gap. */
.message-list.compact.avatars {
  /* Capped at two lines so a tight compact line height (#1186) shrinks the
     tile rather than letting it outgrow the head and first body line it is
     centred on; `lh` here is the list's own line height. */
  --avatar-size: min(2.7em, 2lh);
  /* The same space on the tile's right as the list's own padding gives it on
     the left, so the tile sits centred in its panel. */
  --avatar-gutter: calc(var(--avatar-size) + var(--space-4));
  background-image: linear-gradient(var(--border), var(--border));
  background-size: 1px 100%;
  background-repeat: repeat-y;
  /* Snapped to the pixel grid: the tile is sized in em, so the gutter's edge
     lands between device pixels at most font sizes (2.9em at 14px is 40.6px),
     and a 1px line straddling two of them paints as two lighter half-lines —
     visibly paler than the standard layout's separator in the same colour. */
  background-position: round(calc(var(--space-4) + var(--avatar-gutter)), 1px) 0;
  background-attachment: local;
}
.message-list.compact.avatars .line {
  position: relative;
  padding-left: calc(var(--space-4) + var(--avatar-gutter) + var(--space-5));
}
/* The hairline again, on the row itself: a hovered, selected or highlighted
   row paints its own background over the scroller's and would cut the line,
   where the standard layout's separator (the body's pseudo-element) stays
   through hover. The scroller's copy still spans the gaps between rows. */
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
/* Centred on the run's first two lines — the head and the first body line,
   the height of the row's background when the message is short — so the
   tile sits in the middle of a hovered or highlighted row rather than
   hanging from its top. Past the padding, each line is one `lh`, and the
   tile is never taller than two. */
.message-list.compact.avatars .line > .avatar {
  position: absolute;
  left: var(--space-4);
  top: calc(var(--space-1) + (2lh - var(--avatar-size)) / 2);
}
/* With the body flush under the nick, weight is what tells the head line
   from the text — the same job the standard grid's column gap does. */
.message-list.compact.avatars .line > .head .prefix {
  font-weight: 600;
}
/* Beside the gutter's hairline any body indent reads as a stray margin, so
   the gutter is the indent here and the setting does not apply: the body
   starts at the edge. */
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
/* The same side padding the rows carry, after every divider's own shorthand. */
.message-list > .notice {
  padding-inline: var(--space-6);
}

/* Boundary between read and unread messages. Pinned to the lastReadId
   snapshot taken on buffer activation; advances only after switch-away.
   Dashed border on either side of the label, warn-colored to differentiate
   from the muted "no older messages" notice. */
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

/* Self-presence markers (away / back) and the day-change marker. Same shape
   as the unread divider so they read as a sibling kind of "structural" line,
   but in the muted fg color since they're informational rather than
   action-required. */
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

/* Center label for all flanked markers. Shrinks and wraps as a centered block
   between the two rules (which floor at min-width and stay vertically centered),
   so long labels — the unbounded /away reason worst case — wrap cleanly instead
   of crowding out the lines. overflow-wrap: anywhere only breaks mid-word as a
   last resort for an unbreakable token; word boundaries are preferred so the
   uppercase + letter-spacing styling stays readable. */
.notice-label {
  flex: 0 1 auto;
  min-width: 0;
  text-align: center;
  overflow-wrap: anywhere;
}

/* The disclosure on a consolidated summary (#1430): opens the events it
   folded underneath it. An icon in the line's own colour, so the summary
   still reads as one muted line. */
.cons-toggle {
  background: none;
  border: none;
  color: inherit;
  font: inherit;
  cursor: pointer;
  /* A finger-sized target next to the summary's nicks, each a tap target of
     its own. The negative margin gives the padding back, so the line is laid
     out as if the button were the bare icon, 0.5ch after the text. */
  padding: 0.4em;
  margin: -0.4em;
  margin-left: calc(0.5ch - 0.4em);
  /* Left inline, so the icon's own vertical-align (.lucide) centres it on the
     text's x-height as it does everywhere else. */
}
.cons-toggle:hover {
  color: var(--accent);
}

/* Undo affordance on the /clear divider — text-only button styled inline
   with the label so the whole line reads as one structural anchor. */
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
