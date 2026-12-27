// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Client frames for favorites, the categories of the buffer list and buffer
// numbers.

import type { User } from '../../db/users.js';
import { isDccChatTarget } from '../../../shared/channels.js';
import ircManager from '../irc/ircManager.js';
import { unpinBufferCaseInsensitive } from '../../db/pinnedBuffers.js';
import { favoriteBuffer, reorderFavorites } from '../../db/favoriteBuffers.js';
import { clearBufferNumber, setBufferNumber } from '../../db/bufferNumbers.js';
import { requireBufferForUser, resolveBuffer } from '../../db/bufferResolve.js';
import { isBufferNumber } from '../../../shared/bufferNumbers.js';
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
  bufferNumbersChangedFrame,
  dropCategory,
  fileBuffer,
  verbBuffer,
  fanOut,
  send,
} from './wsHub.js';

export function onFavoriteBuffer(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  const addr = verbBuffer(userId, msg);
  if (addr === null) return;
  const networkId = addr ? Number(addr.networkId) : Number(msg.networkId);
  const target = addr ? addr.target : typeof msg.target === 'string' ? msg.target : '';
  // A `=nick` DCC chat is excluded: a favorited DM files under FRIENDS
  // with a presence dot, and a DCC peer has no presence.
  if (!networkId || !target || target.startsWith(':') || isDccChatTarget(target)) return;
  if (favoriteBuffer(userId, networkId, target)) {
    fanOut(userId, favoritesChangedFrame(userId));
    // One placement per buffer: a favorite renders outside its network
    // group, and a hidden pin would be demoted by every reorder of the
    // visible pins (#405).
    if (unpinBufferCaseInsensitive(userId, networkId, target)) {
      fanOut(userId, pinsChangedFrame(userId, networkId));
    }
    // Friends get through caller ID (#1181).
    ircManager.getConnection(userId, networkId)?.acceptFriendIfOnline(target);
    dropCategory(userId, networkId, target);
  }
}

// Custom categories (#1531). Each handler answers with the whole state
// even when the change is refused, so the asking tab snaps back.
export function onCreateCategory(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  const id = createCategory(userId, msg.name);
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
  // A frame without `collapsed` must not unfold.
  if (typeof msg.id !== 'number' || typeof msg.collapsed !== 'boolean') return;
  setCategoryCollapsed(userId, msg.id, msg.collapsed);
  fanOut(userId, categoriesChangedFrame(userId));
}

export function onSetSectionCollapsed(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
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
  // Id form only: favorites span networks, so target strings cannot
  // address them. No ownership probe: reorderFavorites accepts only ids in
  // the user's favorite set. A refused reorder still echoes the order.
  if (!Array.isArray(msg.bufferIds)) return;
  const raw = msg.bufferIds as unknown[];
  if (raw.every((bid): bid is number => typeof bid === 'number')) {
    reorderFavorites(userId, raw);
  }
  fanOut(userId, favoritesChangedFrame(userId));
}

// Numbered buffers (#1734). `number: null` takes the buffer's number away; a
// number another buffer holds moves here. Any buffer the user has open takes
// one, a server console and the system buffer included. Every socket gets the
// whole state even when the change is refused, so the asking tab snaps back.
// A frame with a `clientId` is also told what happened: the state alone
// cannot say a change was refused.
export function onSetBufferNumber(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  const answer = (result: WsPayload) => {
    if (msg.clientId) send(ws, { kind: 'send-result', clientId: msg.clientId, ...result });
  };
  // By name the system buffer is `networkId: null`.
  const buffer =
    typeof msg.bufferId === 'number'
      ? requireBufferForUser(userId, msg.bufferId)
      : typeof msg.target === 'string' && msg.target
        ? resolveBuffer(userId, msg.networkId == null ? null : Number(msg.networkId), msg.target)
        : undefined;
  if (!buffer) {
    answer({ ok: false, error: 'unknown-buffer' });
  } else if (msg.number === null) {
    answer({ ok: true, data: { number: null, had: clearBufferNumber(userId, buffer.id) } });
  } else if (!isBufferNumber(msg.number)) {
    answer({ ok: false, error: 'invalid-number' });
  } else if (buffer.state === 'closed') {
    // Closing gives the number up, so a closed buffer takes none.
    answer({ ok: false, error: 'buffer-closed' });
  } else {
    const change = setBufferNumber(userId, buffer.id, msg.number);
    answer({ ok: true, data: { number: msg.number, ...change } });
  }
  fanOut(userId, bufferNumbersChangedFrame(userId));
}
