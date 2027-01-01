// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import {
  HashIcon,
  PlugIcon,
  PlusIcon,
  Settings2Icon,
  SettingsIcon,
  UnplugIcon,
  UserPenIcon,
} from '@lucide/vue';
import type { ContextMenuItem } from './useContextMenu.js';
import { checkboxItem, useContextMenu } from './useContextMenu.js';
import { useChannelListModal } from './useChannelListModal.js';
import { useJoinChannelModal } from './useJoinChannelModal.js';
import { useNetworkEditor } from './useNetworkEditor.js';
import { useNotifyLadder } from './useNotifyLadder.js';
import { useProfileEditor } from './useProfileEditor.js';
import { canDisconnect, useNetworksStore, type Network } from '../stores/networks.js';
import { idFor, useBuffersStore } from '../stores/buffers.js';
import { useBufferSettingsModal } from './useBufferSettingsModal.js';

// Reports a refused Reconnect or Disconnect, with the server's reason, in the server buffer.
export function connectionToggleFailed(
  networkId: number,
  wantedDisconnect: boolean,
  err: unknown,
): void {
  const reason = (err instanceof Error && err.message) || 'request failed';
  useBuffersStore().pushMessage({
    networkId,
    target: `:server:${networkId}`,
    type: 'motd',
    text: `could not ${wantedDisconnect ? 'disconnect' : 'connect'}: ${reason}`,
    time: new Date().toISOString(),
  });
}

export function useNetworkActions() {
  const menu = useContextMenu();
  const channelListModal = useChannelListModal();
  const joinChannelModal = useJoinChannelModal();
  const networkEditor = useNetworkEditor();
  const notify = useNotifyLadder();
  const profileEditor = useProfileEditor();
  const bufferSettingsModal = useBufferSettingsModal();
  const networks = useNetworksStore();

  // Takes the decision made when the menu opened. Re-reading the state at click time could
  // fire the opposite of the label: a refused reconnect during a backoff settles the state to
  // 'disconnected', and "Disconnect" would then reconnect (#1136).
  function toggleConnection(networkId: number, offerDisconnect: boolean): void {
    const p = offerDisconnect ? networks.disconnect(networkId) : networks.reconnect(networkId);
    p.catch((err) => connectionToggleFailed(networkId, offerDisconnect, err));
  }

  // Disconnect covers `reconnecting` too: during a backoff it stops the loop (#785).
  function connectionItem(networkId: number): ContextMenuItem {
    const offerDisconnect = canDisconnect(networks.states[networkId]?.state);
    return {
      label: offerDisconnect ? 'Disconnect' : 'Reconnect',
      icon: offerDisconnect ? UnplugIcon : PlugIcon,
      onClick: () => toggleConnection(networkId, offerDisconnect),
    };
  }

  function hideMutedItem(networkId: number): ContextMenuItem {
    const on = !!networks.networkById(networkId)?.hide_muted;
    return checkboxItem('Hide Muted Channels', on, (next) =>
      networks.setHideMuted(networkId, next),
    );
  }

  // The network menu minus the channel actions; the phone's server kebab is this list (#1528).
  function serverBufferItems(networkId: number): ContextMenuItem[] {
    return [
      // Looked up by id at the click: the list is replaced whole when a network
      // changes, so a record held from when the menu opened would be stale.
      {
        label: 'Edit Network',
        icon: SettingsIcon,
        disabled: !networks.networkById(networkId),
        onClick: () => {
          const net = networks.networkById(networkId);
          if (net) networkEditor.open(net);
        },
      },
      {
        label: 'Edit Profile…',
        icon: UserPenIcon,
        disabled: !profileEditor.canOpen(networkId),
        onClick: () => profileEditor.open(networkId),
      },
      connectionItem(networkId),
      // Opens on what is set for the whole network (#1768); the server buffer
      // has its own tab.
      {
        label: 'Network Settings…',
        icon: Settings2Icon,
        onClick: () =>
          bufferSettingsModal.open(networkId, idFor(networkId, `:server:${networkId}`), 'network'),
      },
      { divider: true },
      ...notify.networkItems(networkId),
      { divider: true },
      hideMutedItem(networkId),
    ];
  }

  function buildItems(net: Network): ContextMenuItem[] {
    const state = networks.states[net.id]?.state;
    const isConnected = state === 'connected';
    return [
      // Only Join is gated: the channel list is browsable from cache while disconnected.
      // The gate is `connected`, a socket to send JOIN on, not canDisconnect.
      {
        label: 'Join Channel…',
        icon: PlusIcon,
        disabled: !isConnected,
        onClick: () => joinChannelModal.open(net.id),
      },
      {
        label: 'Channel List…',
        icon: HashIcon,
        onClick: () => channelListModal.open(net.id),
      },
      { divider: true },
      ...serverBufferItems(net.id),
    ];
  }

  function openMenuFromButton(net: Network, buttonEl: Element | null): void {
    if (!buttonEl) return;
    const rect = buttonEl.getBoundingClientRect();
    menu.open(buildItems(net), rect.left, rect.bottom + 2, buttonEl);
  }

  function onNetworkContextMenu(net: Network, x: number, y: number): void {
    menu.open(buildItems(net), x, y);
  }

  return { openMenuFromButton, onNetworkContextMenu, connectionItem, serverBufferItems };
}
