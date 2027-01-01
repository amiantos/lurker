<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<!-- A component of its own so a line arriving in one buffer re-renders one
     row and not the list (#1619). Styled from BufferList through :deep. -->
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
import {
  channelNameIn,
  displayNamesEnabled,
  plainDisplayNameIn,
} from '../../composables/useDisplayNames.js';
import { unreadLabel } from '../../utils/unreadLabel.js';
import {
  isPeerOffline as derivePeerOffline,
  isPeerAway as derivePeerAway,
} from '../../utils/peerPresence.js';
import { dccChatPeer, isChannelTarget, isDccChatTarget } from '../../../../shared/channels.js';

const props = defineProps<{
  buf: Buffer;
  // Non-null, where Buffer.networkId is null for the app-scoped system buffer.
  networkId: number;
  // Set where rows come from any network: the tooltip names the row's network.
  crossNetwork?: boolean;
  // The network's short form, shown when two rows share a name. Empty for none.
  hint?: string;
  grip?: boolean;
}>();

const networks = useNetworksStore();
const buffers = useBuffersStore();
const drafts = useDraftStore();
const ignores = useIgnoresStore();
const settings = useSettingsStore();

// A computed of its own so only the row left and the row entered re-render.
const active = computed(() => networks.activeKey === props.buf.key);

// One computed, not one per field: the list mounts a row per buffer.
const row = computed(() => {
  const { buf, networkId } = props;
  const isServer = buf.target.startsWith(':server:');
  const isChannel = isChannelTarget(buf.target);
  const isDm = !isServer && !isChannel;

  // A mute is an ignore rule carrying NOUNREAD (#359): a "full" count drops to
  // highlights-only. For a muted DM the server reports real highlight matches
  // only (#1192). A timed mute lapses by the clock, which nothing here watches:
  // the row follows when the server's sweep removes the rule.
  const muted = buf.networkId != null && ignores.bufferMutesUnread(buf.networkId, buf.target);
  const display = String(settings.effective('look.buffer_list.unread_display'));
  const mode = muted && display === 'full' ? 'highlights' : display;
  const count = mode === 'full' ? buf.unread : mode === 'highlights' ? buf.highlighted : 0;

  const unjoined =
    isChannel && (buf.joined === false || networks.states[networkId]?.state !== 'connected');

  const peer = isDm && buf.networkId != null ? networks.peerFor(buf.networkId, buf.target) : null;
  const peerOffline = isDm && derivePeerOffline(peer);
  const peerAway = isDm && derivePeerAway(peer);

  // Judged by the DCC session, not the IRC link, which the chat does not need.
  // An unset dccChats means the snapshot has not said which chats are live.
  const dccChatClosed =
    buf.networkId != null &&
    isDccChatTarget(buf.target) &&
    !!networks.states[buf.networkId]?.dccChats &&
    !networks.isDccChatLive(buf.networkId, buf.target);

  // A channel under a name of the user's own (#1698) keeps its real one in the
  // tooltip.
  const ownName = channelNameIn(buf.networkId, buf.target);

  let title: string | undefined;
  if (ownName) title = buf.target;
  if (dccChatClosed) title = `DCC chat with ${dccChatPeer(buf.target)} is not connected`;
  else if (peerOffline) title = `${buf.target} is offline`;
  else if (peerAway) title = `${buf.target} is away`;
  if (props.crossNetwork) {
    const network = networks.networkById(networkId)?.name || `net:${networkId}`;
    title = `${title ?? buf.target} — ${network}`;
  }

  return {
    isServer,
    // A DM shows the peer's display name when one is set (#607), a channel the
    // user's name for it (#1698); key and sort stay on the target.
    label:
      isDm && buf.networkId != null
        ? (plainDisplayNameIn(networks, displayNamesEnabled(settings), buf.networkId, buf.target) ??
          buf.target)
        : (ownName ?? buf.target),
    hasDraft: buf.networkId != null && drafts.hasDraft(buf.networkId, buf.target),
    highlightDot: buf.highlighted > 0 && display !== 'off',
    count,
    title,
    states: {
      unread: buf.unread > 0 && !muted,
      highlighted: buf.highlighted > 0,
      muted,
      'not-joined': unjoined,
      'peer-away': peerAway,
      'peer-offline': peerOffline,
      'dcc-closed': dccChatClosed,
    },
  };
});

// The composable is made when a menu is asked for, not once per row.
function onContextMenu(e: MouseEvent): void {
  useBufferActions().openMenuFor(props.buf, e.clientX, e.clientY);
}
function onActionsClick(e: MouseEvent): void {
  useBufferActions().openMenuFromButton(props.buf, e.currentTarget as Element);
}
</script>
