// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Client frames for favorites and the categories of the buffer list.

import type { User } from '../../db/users.js';
import { isDccChatTarget } from '../../../shared/channels.js';
import ircManager from '../irc/ircManager.js';
import { unpinBufferCaseInsensitive } from '../../db/pinnedBuffers.js';
import { favoriteBuffer, reorderFavorites } from '../../db/favoriteBuffers.js';
import {
  createCategory,
  renameCategory,
  deleteCategory,
  reorderCategories,
  setCategoryCollapsed,
  setSectionCollapsed,
  isSidebarSection,
  reorderCategoryBuffers,
} from '../../db/categories.js';
import {
  type LurkerWebSocket,
  type WsPayload,
  pinsChangedFrame,
  dropFavorite,
  favoritesChangedFrame,
  categoriesChangedFrame,
  dropCategory,
  fileBuffer,
  verbBuffer,
  fanOut,
} from './wsHub.js';

export function onFavoriteBuffer(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  const addr = verbBuffer(userId, msg);
  if (addr === null) return;
  const networkId = addr ? Number(addr.networkId) : Number(msg.networkId);
  const target = addr ? addr.target : typeof msg.target === 'string' ? msg.target : '';
  // Server/system pseudo-buffers aren't favoritable rows, and neither is a
  // `=nick` DCC chat: a favorite files a DM under FRIENDS with a presence
  // dot, and a DCC peer has no presence — the socket is the whole story.
  if (!networkId || !target || target.startsWith(':') || isDccChatTarget(target)) return;
  if (favoriteBuffer(userId, networkId, target)) {
    fanOut(userId, favoritesChangedFrame(userId));
    // Favorite implies unpin (the mirror of close⇒unpin): a favorited
    // buffer renders in its FRIENDS/FAVORITES section instead of its
    // network group, so a surviving pin row would be invisible — and a
    // hidden pin gets silently demoted by every subset reorder of the
    // pins the user CAN see (#405's accepted semantics turned into
    // data loss). One placement per buffer: unfavorite returns it to
    // the network group unpinned.
    if (unpinBufferCaseInsensitive(userId, networkId, target)) {
      fanOut(userId, pinsChangedFrame(userId, networkId));
    }
    // Friends get through caller ID (#1181).
    ircManager.getConnection(userId, networkId)?.acceptFriendIfOnline(target);
    // Favorites/Friends is its home now, not a category (#1531).
    dropCategory(userId, networkId, target);
  }
}

// Custom categories (#1531). Every one of these answers with the whole
// authoritative state, written or not: a refused change (a stale id, a
// name already taken) snaps the asking tab back, as reorder-favorites does.
export function onCreateCategory(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  const id = createCategory(userId, msg.name);
  // With a buffer named, the new category takes it: one step, so the
  // asker need not wait on an id to file it.
  if (id != null && (msg.bufferId != null || msg.target != null)) {
    fileBuffer(userId, msg, id);
  }
  fanOut(userId, categoriesChangedFrame(userId));
}

export function onRenameCategory(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  if (typeof msg.id === 'number') renameCategory(userId, msg.id, msg.name);
  fanOut(userId, categoriesChangedFrame(userId));
}

export function onDeleteCategory(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  // Its buffers go back to their networks; nothing is closed.
  if (typeof msg.id === 'number') deleteCategory(userId, msg.id);
  fanOut(userId, categoriesChangedFrame(userId));
}

export function onReorderCategories(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  if (Array.isArray(msg.ids)) reorderCategories(userId, msg.ids as unknown[]);
  fanOut(userId, categoriesChangedFrame(userId));
}

export function onSetCategoryCollapsed(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  // A frame without the value says nothing; it must not unfold.
  if (typeof msg.id !== 'number' || typeof msg.collapsed !== 'boolean') return;
  setCategoryCollapsed(userId, msg.id, msg.collapsed);
  fanOut(userId, categoriesChangedFrame(userId));
}

export function onSetSectionCollapsed(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  // FRIENDS or FAVORITES, folded as a category is.
  if (!isSidebarSection(msg.section) || typeof msg.collapsed !== 'boolean') return;
  setSectionCollapsed(userId, msg.section, msg.collapsed);
  fanOut(userId, categoriesChangedFrame(userId));
}

export function onSetBufferCategory(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  if (msg.categoryId === null || typeof msg.categoryId === 'number') {
    fileBuffer(userId, msg, msg.categoryId);
  }
  fanOut(userId, categoriesChangedFrame(userId));
}

export function onReorderCategoryBuffers(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  if (typeof msg.categoryId === 'number' && Array.isArray(msg.bufferIds)) {
    reorderCategoryBuffers(userId, msg.categoryId, msg.bufferIds as unknown[]);
  }
  fanOut(userId, categoriesChangedFrame(userId));
}

export function onUnfavoriteBuffer(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  const addr = verbBuffer(userId, msg);
  if (addr === null) return;
  const networkId = addr ? Number(addr.networkId) : Number(msg.networkId);
  const target = addr ? addr.target : typeof msg.target === 'string' ? msg.target : '';
  if (!networkId || !target) return;
  dropFavorite(userId, networkId, target);
}

export function onReorderFavorites(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  // Id-form only: favorites span networks, so bare target strings can't
  // address them, and every client has the ids from favorites-changed.
  // No per-id ownership probe: reorderFavorites accepts only ids in the
  // USER'S favorite set (membership implies ownership — every insert
  // path is user-keyed), and a foreign/stale/duplicate id makes it
  // return null without writing. Both outcomes echo the authoritative
  // order — success carries the new order, mismatch snaps the
  // originating tab back (reorder-pins' stale-set policy).
  if (!Array.isArray(msg.bufferIds)) return;
  const raw = msg.bufferIds as unknown[];
  if (raw.every((bid): bid is number => typeof bid === 'number')) {
    reorderFavorites(userId, raw);
  }
  fanOut(userId, favoritesChangedFrame(userId));
}
