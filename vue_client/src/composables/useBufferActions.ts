// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import {
  FolderCheckIcon,
  FolderIcon,
  FolderMinusIcon,
  FolderPlusIcon,
  IdCardIcon,
  LogInIcon,
  PinIcon,
  PinOffIcon,
  Settings2Icon,
  SlidersHorizontalIcon,
  StarIcon,
  StarOffIcon,
  StickyNoteIcon,
  UserMinusIcon,
  UserPlusIcon,
  XIcon,
} from '@lucide/vue';
import type { ContextMenuItem } from './useContextMenu.js';
import { useBuffersStore } from '../stores/buffers.js';
import { useNetworksStore } from '../stores/networks.js';
import { sameNameLoose } from '../utils/foldName.js';
import { usePinsStore } from '../stores/pins.js';
import { useCategoriesStore } from '../stores/categories.js';
import { useFavoritesStore } from '../stores/favorites.js';
import { useNickNotesStore } from '../stores/nickNotes.js';
import { useWhoisStore } from '../stores/whois.js';
import { dccActionItems } from './dccActionItems.js';
import { useContextMenu } from './useContextMenu.js';
import { useNotifyLadder } from './useNotifyLadder.js';
import { useChannelModal } from './useChannelModal.js';
import { useBufferSettingsModal } from './useBufferSettingsModal.js';
import { socketSend } from './useSocket.js';
import { isChannelTarget, isDccChatTarget, dccChatPeer } from '../../../shared/channels.js';

export interface BufferLike {
  // The server's stable buffer id, when known.
  id?: number;
  // null for the app-scoped system buffer (#355), which gets no menu.
  networkId: number | null;
  target: string;
}

export interface BufferActionsAPI {
  buildItems(buf: BufferLike | null | undefined): ContextMenuItem[];
  openMenuFor(buf: BufferLike | null | undefined, x: number, y: number): void;
  openMenuFromButton(buf: BufferLike | null | undefined, buttonEl: Element | null): void;
}

// Menu items for a channel/DM buffer, shared by the sidebar right-click and
// the topic-bar cog. Server buffers are not handled here.
export function useBufferActions(): BufferActionsAPI {
  const buffers = useBuffersStore();
  const networks = useNetworksStore();
  const pins = usePinsStore();
  const categories = useCategoriesStore();
  const favorites = useFavoritesStore();
  const nickNotes = useNickNotesStore();
  const whois = useWhoisStore();
  const menu = useContextMenu();
  const notify = useNotifyLadder();
  const channelModal = useChannelModal();
  const bufferSettingsModal = useBufferSettingsModal();

  function buildItems(buf: BufferLike | null | undefined): ContextMenuItem[] {
    // A const so the narrowing to `number` survives inside the onClick closures.
    const networkId = buf?.networkId;
    if (!buf || networkId == null || buf.target.startsWith(':server:')) return [];
    // '&', '+' and '!' targets are channels too, matching the server's kindForTarget.
    const isChannel = isChannelTarget(buf.target);
    // A `=nick` DCC chat: profile/note actions take the peer, since openViewer
    // puts its argument straight into `WHOIS <nick>` on the wire. Not favoritable.
    const isDccChat = isDccChatTarget(buf.target);
    const peerNick = isDccChat ? dccChatPeer(buf.target) : buf.target;
    const kind = isChannel ? 'Channel' : isDccChat ? 'DCC Chat' : 'DM';
    const pinned = pins.isPinned(buf.id);
    const favorited = !isDccChat && favorites.isFavorite(networkId, buf.target);
    const favoriteSection = isChannel ? 'Favorites' : 'Friends';
    const items: ContextMenuItem[] = [];
    // A parted channel (#873) stays in the sidebar, so Join leads. A JOIN needs a
    // live connection.
    if (isChannel && buffers.findByTarget(networkId, buf.target)?.joined === false) {
      items.push(
        {
          label: 'Join Channel',
          icon: LogInIcon,
          disabled: networks.states[networkId]?.state !== 'connected',
          onClick: () => buffers.joinOrToast(networkId, buf.target),
        },
        { divider: true },
      );
    }
    // A favorited buffer cannot be pinned (the server unpins on favorite).
    // Favoriting a pinned buffer is allowed: the server drops the pin.
    if (!favorited) {
      items.push(
        pinned
          ? {
              label: `Unpin ${kind}`,
              icon: PinOffIcon,
              onClick: () => pins.unpin(buf),
            }
          : {
              label: `Pin ${kind}`,
              icon: PinIcon,
              onClick: () => pins.pin(buf),
            },
      );
    }
    if (!isDccChat) {
      items.push(
        favorited
          ? {
              label: `Remove from ${favoriteSection}`,
              icon: isChannel ? StarOffIcon : UserMinusIcon,
              onClick: () => favorites.unfavorite(networkId, buf.target),
            }
          : {
              label: `Add to ${favoriteSection}`,
              icon: isChannel ? StarIcon : UserPlusIcon,
              onClick: () => favorites.favorite(networkId, buf.target),
            },
      );
    }
    // Custom categories (#1531), in a submenu so a long list does not lengthen this menu.
    const inCategory = categories.categoryOf(networkId, buf.target);
    const categoryItems: ContextMenuItem[] = categories.categories.map((category) => {
      const here = inCategory?.id === category.id;
      return {
        label: category.name,
        icon: here ? FolderCheckIcon : FolderIcon,
        disabled: here,
        onClick: () => categories.place(networkId, buf.target, category.id),
      };
    });
    if (categoryItems.length) categoryItems.push({ divider: true });
    categoryItems.push({
      label: 'New Category…',
      icon: FolderPlusIcon,
      onClick: () => categories.openCreate({ networkId, target: buf.target }),
    });
    if (inCategory) {
      categoryItems.push({
        label: `Remove from ${inCategory.name}`,
        icon: FolderMinusIcon,
        onClick: () => categories.place(networkId, buf.target, null),
      });
    }
    items.push({ divider: true }, { label: 'Category', icon: FolderIcon, submenu: categoryItems });
    // Notify ladder (#359): DMs have no "Highlights only" rung, since every DM is a highlight.
    items.push(
      { divider: true },
      ...(isChannel
        ? notify.channelItems(networkId, buf.target, buf.id)
        : notify.dmItems(networkId, buf.target)),
    );
    if (isChannel) {
      // For this channel, not the one on screen (#727).
      items.push(
        { divider: true },
        {
          label: 'Channel Settings…',
          icon: SlidersHorizontalIcon,
          onClick: () => channelModal.open(networkId, buf.target),
        },
      );
    } else {
      // DM-only: a channel menu has no single nick to act on.
      const hasNote = nickNotes.hasNote(networkId, peerNick);
      items.push(
        { divider: true },
        {
          label: 'View Profile…',
          icon: IdCardIcon,
          onClick: () => whois.openViewer(networkId, peerNick),
        },
        {
          label: hasNote ? 'Edit Note…' : 'Add Note…',
          icon: StickyNoteIcon,
          onClick: () => nickNotes.openEditor(networkId, peerNick),
        },
      );
      // DCC (#1085, #1157). Not on a DM with yourself: the server ignores its own
      // offer, leaving a `=nick` buffer and a listener waiting on nobody.
      if (!sameNameLoose(networkId, networks.states[networkId]?.nick, peerNick)) {
        items.push(...dccActionItems(networkId, peerNick));
      }
      items.push({ divider: true });
    }
    // What is set for this buffer alone, or for its network (#1768). With
    // Channel Settings in a channel's menu, a block of its own in a DM's.
    items.push({
      label: 'Buffer Settings…',
      icon: Settings2Icon,
      disabled: buf.id == null,
      onClick: () => bufferSettingsModal.open(networkId, buf.id),
    });
    // Closing a channel also PARTs it. Reversible, so no confirmation.
    items.push(
      { divider: true },
      {
        label: `Close ${kind}`,
        icon: XIcon,
        onClick: () =>
          socketSend({ type: 'close-buffer', networkId, target: buf.target, bufferId: buf.id }),
      },
    );
    return items;
  }

  function openMenuFor(buf: BufferLike | null | undefined, x: number, y: number): void {
    const items = buildItems(buf);
    if (items.length === 0) return;
    menu.open(items, x, y);
  }

  // buttonEl is passed on so re-clicking the same trigger toggles the menu closed.
  function openMenuFromButton(buf: BufferLike | null | undefined, buttonEl: Element | null): void {
    if (!buttonEl) return;
    const items = buildItems(buf);
    if (items.length === 0) return;
    const rect = buttonEl.getBoundingClientRect();
    menu.open(items, rect.left, rect.bottom + 2, buttonEl);
  }

  return { buildItems, openMenuFor, openMenuFromButton };
}
