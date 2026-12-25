<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<!-- One channel or DM row of the buffer list: under a network (pinned or not),
     under FRIENDS / FAVORITES, or in a category. A component of its own so a
     line arriving in one buffer re-renders one row and not the list (#1619):
     everything a row shows about its buffer (unread, highlight, presence,
     draft, whether it is the one you are in) is read here, and BufferList
     reads none of it to draw an open list.

     Its styles stay in BufferList (through :deep), with the list's. -->
<template>
  <li
    :class="[{ active }, row.states]"
    :title="row.title"
    @click="buffers.activate(networkId, buf.target)"
    @contextmenu.prevent="onContextMenu"
  >
    <span class="label">{{ row.label }}<span v-if="hint" class="net-hint">{{ hint }}</span></span>
    <span v-if="row.hasDraft" class="badge draft" title="unsent draft" aria-label="unsent draft"
      ><PencilIcon
    /></span>
    <span
      v-if="row.highlightDot"
      class="badge highlight"
      :title="`${buf.highlighted} highlight${buf.highlighted === 1 ? '' : 's'}`"
    ></span>
    <span v-if="row.count > 0" class="badge">{{ unreadLabel(row.count) }}</span>
    <button
      v-if="!row.isServer"
      type="button"
      class="row-actions"
      title="Actions"
      aria-label="Buffer actions"
      @click.stop="onActionsClick"
      @contextmenu.stop.prevent
    >
      <EllipsisVerticalIcon />
    </button>
    <span
      v-if="grip"
      class="drag-grip row-grip"
      aria-hidden="true"
      @click.stop
      @contextmenu.stop.prevent
      ><GripVerticalIcon
    /></span>
  </li>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { EllipsisVerticalIcon, GripVerticalIcon, PencilIcon } from '@lucide/vue';
import { useNetworksStore } from '../../stores/networks.js';
import { useBuffersStore, type Buffer } from '../../stores/buffers.js';
import { useDraftStore } from '../../stores/drafts.js';
import { useIgnoresStore } from '../../stores/ignores.js';
import { useSettingsStore } from '../../stores/settings.js';
import { useBufferActions } from '../../composables/useBufferActions.js';
import { displayNamesEnabled, plainDisplayNameIn } from '../../composables/useDisplayNames.js';
import { unreadLabel } from '../../utils/unreadLabel.js';
import {
  isPeerOffline as derivePeerOffline,
  isPeerAway as derivePeerAway,
} from '../../utils/peerPresence.js';
import { dccChatPeer, isChannelTarget, isDccChatTarget } from '../../../../shared/channels.js';

const props = defineProps<{
  buf: Buffer;
  // The network the row is drawn for: non-null where Buffer.networkId is
  // nullable for the app-scoped system buffer.
  networkId: number;
  // Under FRIENDS, FAVORITES or a category, where rows come from any network:
  // the tooltip names the row's network.
  crossNetwork?: boolean;
  // And the network's short form, printed after the label when two rows
  // there share a name. Empty for none.
  hint?: string;
  // The list is in its edit mode and this row is one that drags: it shows
  // the grip a finger drags it by.
  grip?: boolean;
}>();

const networks = useNetworksStore();
const buffers = useBuffersStore();
const drafts = useDraftStore();
const ignores = useIgnoresStore();
const settings = useSettingsStore();

// Whether this is the buffer you are in. A computed of its own: every row
// reads the active key, and only the row left and the row entered may
// re-render for it.
const active = computed(() => networks.activeKey === `${props.networkId}::${props.buf.target}`);

// Everything else the row shows, in one computed and not one each: a list
// mounts a row per buffer, and a phone mounts the list each time it comes
// back to it.
const row = computed(() => {
  const { buf, networkId } = props;
  const isServer = buf.target.startsWith(':server:');
  const isChannel = isChannelTarget(buf.target);
  const isDm = !isServer && !isChannel;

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
  // A timed mute lapses by the clock, which nothing here watches: the row
  // follows when the server's sweep says the rule is gone.
  const muted = buf.networkId != null && ignores.bufferMutesUnread(buf.networkId, buf.target);
  const display = String(settings.effective('look.buffer_list.unread_display'));
  const mode = muted && display === 'full' ? 'highlights' : display;
  const count = mode === 'full' ? buf.unread : mode === 'highlights' ? buf.highlighted : 0;

  // Channels render dimmed when we're either explicitly parted (joined=false)
  // or when the network itself isn't connected — in both cases the buffer is
  // just a history view, not a live channel. DMs and server buffers have no
  // "joined" concept and are never dimmed by this rule.
  const unjoined =
    isChannel && (buf.joined === false || networks.states[networkId]?.state !== 'connected');

  const peer = isDm && buf.networkId != null ? networks.peerFor(buf.networkId, buf.target) : null;
  const peerOffline = isDm && derivePeerOffline(peer);
  const peerAway = isDm && derivePeerAway(peer);

  // A `=nick` DCC chat with no live session: a history view, like a parted
  // channel. By the session alone, not the IRC link, which the chat does not
  // need. Only once the snapshot has said which chats are live: an unset list
  // is not an empty one.
  const dccChatClosed =
    buf.networkId != null &&
    isDccChatTarget(buf.target) &&
    !!networks.states[buf.networkId]?.dccChats &&
    !networks.isDccChatLive(buf.networkId, buf.target);

  // What the row says of its peer, and, where rows come from any network, of
  // which network it is.
  let title: string | undefined;
  if (dccChatClosed) title = `DCC chat with ${dccChatPeer(buf.target)} is not connected`;
  else if (peerOffline) title = `${buf.target} is offline`;
  else if (peerAway) title = `${buf.target} is away`;
  if (props.crossNetwork) {
    const network = networks.networkById(networkId)?.name || `net:${networkId}`;
    title = `${title ?? buf.target} — ${network}`;
  }

  return {
    isServer,
    // A DM row prints the peer's display name when they set one (#607); the
    // row's key and sort stay on the target.
    label:
      isDm && buf.networkId != null
        ? (plainDisplayNameIn(networks, displayNamesEnabled(settings), buf.networkId, buf.target) ??
          buf.target)
        : buf.target,
    hasDraft: buf.networkId != null && drafts.hasDraft(buf.networkId, buf.target),
    highlightDot: buf.highlighted > 0 && display !== 'off',
    count,
    title,
    states: {
      // Muted channels withhold the plain-unread cue (color/bold/edge arrow all
      // key off this class). `highlighted` is left untouched so mentions still
      // light the row up in the highlight color.
      unread: buf.unread > 0 && !muted,
      highlighted: buf.highlighted > 0,
      // The resting states (#1433), each with a colour of its own.
      muted,
      'not-joined': unjoined,
      'peer-away': peerAway,
      'peer-offline': peerOffline,
      'dcc-closed': dccChatClosed,
    },
  };
});

// The buffer's menu: at the pointer for a right-click, anchored to the kebab
// for a click on it. The composable is made when a menu is asked for, not
// once per row.
function onContextMenu(e: MouseEvent): void {
  useBufferActions().openMenuFor(props.buf, e.clientX, e.clientY);
}
function onActionsClick(e: MouseEvent): void {
  useBufferActions().openMenuFromButton(props.buf, e.currentTarget as Element);
}
</script>
