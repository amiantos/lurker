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
    :class="classes"
    :title="title"
    @click="buffers.activate(networkId, buf.target)"
    @contextmenu.prevent="onContextMenu"
  >
    <span class="label">{{ label }}<span v-if="hint" class="net-hint">{{ hint }}</span></span>
    <span v-if="hasDraft" class="badge draft" title="unsent draft" aria-label="unsent draft"
      ><PencilIcon
    /></span>
    <span
      v-if="buf.highlighted > 0 && unreadDisplay !== 'off'"
      class="badge highlight"
      :title="`${buf.highlighted} highlight${buf.highlighted === 1 ? '' : 's'}`"
    ></span>
    <span v-if="count > 0" class="badge">{{ unreadLabel(count) }}</span>
    <button
      v-if="!isServer"
      type="button"
      class="row-actions"
      title="Actions"
      aria-label="Buffer actions"
      @click.stop="onActionsClick"
      @contextmenu.stop.prevent
    >
      <EllipsisVerticalIcon />
    </button>
  </li>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { EllipsisVerticalIcon, PencilIcon } from '@lucide/vue';
import { useNetworksStore } from '../stores/networks.js';
import { useBuffersStore, type Buffer } from '../stores/buffers.js';
import { useDraftStore } from '../stores/drafts.js';
import { useIgnoresStore } from '../stores/ignores.js';
import { useSettingsStore } from '../stores/settings.js';
import { useBufferActions } from '../composables/useBufferActions.js';
import { stripFormatting } from '../../../shared/textMatch.js';
import { unreadLabel } from '../utils/unreadLabel.js';
import {
  isPeerOffline as derivePeerOffline,
  isPeerAway as derivePeerAway,
} from '../utils/peerPresence.js';
import { dccChatPeer, isChannelTarget, isDccChatTarget } from '../../../shared/channels.js';

const props = defineProps<{
  buf: Buffer;
  // The network the row is drawn for: non-null where Buffer.networkId is
  // nullable for the app-scoped system buffer.
  networkId: number;
  // Under FRIENDS, FAVORITES or a category, where rows come from any network:
  // the network's name, for the tooltip.
  networkName?: string;
  // And its short form, printed after the label when two rows there share a
  // name. Empty for none.
  hint?: string;
}>();

const networks = useNetworksStore();
const buffers = useBuffersStore();
const drafts = useDraftStore();
const ignores = useIgnoresStore();
const settings = useSettingsStore();

const isServer = computed(() => props.buf.target.startsWith(':server:'));
const isDm = computed(() => !isServer.value && !isChannelTarget(props.buf.target));

// A DM row prints the peer's display name when they set one (#607); the
// row's key and sort stay on the target. (useDisplayNames' labelFor, inlined:
// a composable per row would be a computed per row.)
const label = computed(() => {
  const { buf } = props;
  if (!isDm.value || buf.networkId == null) return buf.target;
  if (settings.effective('look.nick.display_names') === false) return buf.target;
  const name = networks.metadataFor(buf.networkId, buf.target)?.displayName;
  const plain = name ? stripFormatting(name).trim() : '';
  return plain || buf.target;
});

const hasDraft = computed(
  () => props.buf.networkId != null && drafts.hasDraft(props.buf.networkId, props.buf.target),
);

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
const muted = computed(
  () =>
    props.buf.networkId != null && ignores.bufferMutesUnread(props.buf.networkId, props.buf.target),
);
const unreadDisplay = computed(() => String(settings.effective('look.buffer_list.unread_display')));
const count = computed(() => {
  const mode = muted.value && unreadDisplay.value === 'full' ? 'highlights' : unreadDisplay.value;
  if (mode === 'full') return props.buf.unread;
  if (mode === 'highlights') return props.buf.highlighted;
  return 0;
});

// Channels render dimmed when we're either explicitly parted (joined=false)
// or when the network itself isn't connected — in both cases the buffer is
// just a history view, not a live channel. DMs and server buffers have no
// "joined" concept and are never dimmed by this rule.
const unjoined = computed(() => {
  if (!isChannelTarget(props.buf.target)) return false;
  if (props.buf.joined === false) return true;
  return networks.states[props.networkId]?.state !== 'connected';
});

const peer = computed(() =>
  isDm.value && props.buf.networkId != null
    ? networks.peerFor(props.buf.networkId, props.buf.target)
    : null,
);
const peerOffline = computed(() => isDm.value && derivePeerOffline(peer.value));
const peerAway = computed(() => isDm.value && derivePeerAway(peer.value));

// A `=nick` DCC chat with no live session: a history view, like a parted
// channel. By the session alone, not the IRC link, which the chat does not
// need. Only once the snapshot has said which chats are live: an unset list
// is not an empty one.
const dccChatClosed = computed(() => {
  const { buf } = props;
  if (buf.networkId == null || !isDccChatTarget(buf.target)) return false;
  if (!networks.states[buf.networkId]?.dccChats) return false;
  return !networks.isDccChatLive(buf.networkId, buf.target);
});

// A computed of its own: every row reads the active key, and only the row
// left and the row entered may re-render for it.
const active = computed(() => networks.activeKey === `${props.networkId}::${props.buf.target}`);
const classes = computed(() => ({
  active: active.value,
  // Muted channels withhold the plain-unread cue (color/bold/edge arrow all
  // key off this class). `highlighted` is left untouched so mentions still
  // light the row up in the highlight color.
  unread: props.buf.unread > 0 && !muted.value,
  highlighted: props.buf.highlighted > 0,
  // The resting states (#1433), each with a colour of its own.
  muted: muted.value,
  'not-joined': unjoined.value,
  'peer-away': peerAway.value,
  'peer-offline': peerOffline.value,
  'dcc-closed': dccChatClosed.value,
}));

// What the row says of its peer, and, where rows come from any network, of
// which network it is.
const title = computed(() => {
  const { buf } = props;
  let presence: string | undefined;
  if (dccChatClosed.value) presence = `DCC chat with ${dccChatPeer(buf.target)} is not connected`;
  else if (peerOffline.value) presence = `${buf.target} is offline`;
  else if (peerAway.value) presence = `${buf.target} is away`;
  if (!props.networkName) return presence;
  return `${presence ?? buf.target} — ${props.networkName}`;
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
