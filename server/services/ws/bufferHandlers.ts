// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type { User } from '../../db/users.js';
import { asPageUnit } from '../../../shared/eventFilter.js';
import { isChannelTarget } from '../../../shared/channels.js';
import ircManager from '../irc/ircManager.js';
import { maxIdByBuffer, maxIdForBuffer } from '../../db/messages.js';
import { getReadState, setClearedState } from '../../db/bufferReads.js';
import { kindForTarget } from '../../db/buffers.js';
import { resolveBuffer, requireBufferForUser } from '../../db/bufferResolve.js';
import { pinBuffer, unpinBuffer, reorderPins } from '../../db/pinnedBuffers.js';
import { setNicklistCollapsed } from '../../db/nicklistCollapsed.js';
import { addBookmark, removeBookmark } from '../../db/bookmarks.js';
import { setChannelNotifyAlways, getChannelFlags } from '../../db/channelNotify.js';
import { validate } from '../settingsRegistry.js';
import { setBufferRetentionById } from '../../db/bufferRetention.js';
import { markBufferDirty } from '../../db/retention.js';
import {
  type LurkerWebSocket,
  type WsPayload,
  SYSTEM_TARGET,
  pinsChangedFrame,
  dropFavorite,
  dropCategory,
  verbBuffer,
  isHiddenClosedBuffer,
  closedBufferKeySet,
  handleOpenBuffer,
  fanOut,
  broadcastReadState,
  closeBuffer,
} from './wsHub.js';
import { rejectField } from './replies.js';

export function onJoin(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  // The channel reaches the case-folder, which takes only a string.
  if (typeof msg.channel !== 'string') {
    rejectField(ws, msg, 'channel');
    return;
  }
  ircManager.joinChannel(
    userId,
    msg.networkId as number,
    msg.channel,
    typeof msg.key === 'string' ? msg.key : undefined,
  );
}

export function onOpenBuffer(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  // A write: reopens a closed row, mints a DM row, or JOINs. The id form
  // addresses an existing row only; the name form is the mint/JOIN path.
  const addr = verbBuffer(userId, msg);
  if (addr === null) return;
  handleOpenBuffer(
    ws,
    userId,
    addr ? Number(addr.networkId) : Number(msg.networkId),
    addr ? addr.target : typeof msg.target === 'string' ? msg.target : '',
    asPageUnit(msg.countBy),
  );
}

export function onPart(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  if (typeof msg.channel !== 'string') {
    rejectField(ws, msg, 'channel');
    return;
  }
  ircManager.partChannel(
    userId,
    msg.networkId as number,
    msg.channel,
    typeof msg.reason === 'string' ? msg.reason : undefined,
  );
}

export function onCloseBuffer(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  const addr = verbBuffer(userId, msg);
  if (addr === null) return;
  const networkId = addr ? Number(addr.networkId) : Number(msg.networkId);
  const target = addr ? addr.target : typeof msg.target === 'string' ? msg.target : '';
  // The server pseudo-buffer is the per-network log and cannot be closed.
  if (!networkId || !target || target.startsWith(':server:')) return;
  closeBuffer(userId, networkId, target, {
    reason: typeof msg.reason === 'string' ? msg.reason : undefined,
    bufferId: addr?.bufferId,
    originWs: ws,
  });
}

export function onMarkRead(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  const addr = verbBuffer(userId, msg);
  if (addr === null) return;
  const target = addr ? addr.target : (msg.target as string);
  const requested = Number(msg.messageId);
  if (!target || !Number.isFinite(requested) || requested <= 0) return;
  // The system buffer (#355) has no network; its read pointer keys on a
  // NULL network_id.
  const networkId = addr ? addr.networkId : target === SYSTEM_TARGET ? null : Number(msg.networkId);
  if (networkId !== null && !networkId) return;
  const lastReadId = ircManager.markRead(userId, networkId, target, requested);
  broadcastReadState(userId, networkId, target, lastReadId, addr?.bufferId);
}

export function onClearBuffer(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  // The boundary is computed here so a message persisted between client
  // send and server receive is hidden too.
  const addr = verbBuffer(userId, msg);
  if (addr === null) return;
  const networkId = addr ? Number(addr.networkId) : Number(msg.networkId);
  const target = addr ? addr.target : typeof msg.target === 'string' ? msg.target : '';
  if (!networkId || !target) return;
  const boundary = maxIdForBuffer(networkId, target);
  if (boundary <= 0) return;
  const next = setClearedState(userId, networkId, target, boundary, new Date().toISOString());
  fanOut(userId, {
    kind: 'buffer-cleared',
    networkId,
    target,
    bufferId: addr?.bufferId ?? resolveBuffer(userId, networkId, target)?.id ?? null,
    clearedBeforeId: next.clearedBeforeId,
    clearedAt: next.clearedAt,
  });
}

export function onUnclearBuffer(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  const addr = verbBuffer(userId, msg);
  if (addr === null) return;
  const networkId = addr ? Number(addr.networkId) : Number(msg.networkId);
  const target = addr ? addr.target : typeof msg.target === 'string' ? msg.target : '';
  if (!networkId || !target) return;
  setClearedState(userId, networkId, target, 0, null);
  fanOut(userId, {
    kind: 'buffer-cleared',
    networkId,
    target,
    bufferId: addr?.bufferId ?? resolveBuffer(userId, networkId, target)?.id ?? null,
    clearedBeforeId: 0,
    clearedAt: null,
  });
}

export function onMarkAllRead(ws: LurkerWebSocket, user: User): void {
  const userId = user.id;
  // A closed buffer's read pointer is still clamped, or reopening it
  // resurfaces the stale unread. If it is also not joined, its read-state
  // is not broadcast: the client would re-materialize it in the sidebar (#319).
  const closed = closedBufferKeySet(userId);
  for (const conn of ircManager.listConnections(userId)) {
    const networkId = conn.network.id;
    for (const row of maxIdByBuffer(networkId)) {
      const target = row.target;
      const maxId = Number(row.maxId);
      if (!target || !Number.isFinite(maxId) || maxId <= 0) continue;
      const before = getReadState(userId, networkId, target);
      if (before >= maxId) continue;
      const after = ircManager.markRead(userId, networkId, target, maxId);
      if (isHiddenClosedBuffer(closed, conn, networkId, target)) continue;
      broadcastReadState(userId, networkId, target, after);
    }
  }
}

export function onPinBuffer(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  const addr = verbBuffer(userId, msg);
  if (addr === null) return;
  const networkId = addr ? Number(addr.networkId) : Number(msg.networkId);
  const target = addr ? addr.target : typeof msg.target === 'string' ? msg.target : '';
  // The server pseudo-buffer is the network header row, not pinnable.
  if (!networkId || !target || target.startsWith(':server:')) return;
  pinBuffer(userId, networkId, target);
  fanOut(userId, pinsChangedFrame(userId, networkId));
  // One placement per buffer: a pin on a favorited buffer would be invisible.
  dropFavorite(userId, networkId, target);
  // A pin does not show in a category either (#1531).
  dropCategory(userId, networkId, target);
}

export function onUnpinBuffer(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  const addr = verbBuffer(userId, msg);
  if (addr === null) return;
  const networkId = addr ? Number(addr.networkId) : Number(msg.networkId);
  const target = addr ? addr.target : typeof msg.target === 'string' ? msg.target : '';
  if (!networkId || !target) return;
  unpinBuffer(userId, networkId, target);
  fanOut(userId, pinsChangedFrame(userId, networkId));
}

export function onReorderPins(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  const networkId = Number(msg.networkId);
  if (!networkId || (!Array.isArray(msg.targets) && !Array.isArray(msg.bufferIds))) return;
  // An id that does not resolve to this user's buffer means a stale
  // client set: fall through to the authoritative echo.
  let targets: string[] | null = null;
  if (Array.isArray(msg.bufferIds)) {
    targets = [];
    for (const bid of msg.bufferIds as unknown[]) {
      const b = typeof bid === 'number' ? requireBufferForUser(userId, bid) : undefined;
      if (!b || b.networkId !== networkId) {
        targets = null;
        break;
      }
      targets.push(b.target);
    }
  } else {
    targets = (msg.targets as unknown[]).filter((t): t is string => typeof t === 'string' && !!t);
  }
  const next = targets === null ? null : reorderPins(userId, networkId, targets);
  if (next === null) {
    // Set mismatch from a concurrent pin/unpin: echo the current order so
    // the sender snaps back.
    fanOut(userId, pinsChangedFrame(userId, networkId));
    return;
  }
  fanOut(userId, pinsChangedFrame(userId, networkId));
}

export function onSetNicklistCollapsed(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  const addr = verbBuffer(userId, msg);
  if (addr === null) return;
  const networkId = addr ? Number(addr.networkId) : Number(msg.networkId);
  const target = addr ? addr.target : typeof msg.target === 'string' ? msg.target : '';
  if (!networkId || !isChannelTarget(target)) return;
  const collapsed = !!msg.collapsed;
  setNicklistCollapsed(userId, networkId, target, collapsed);
  fanOut(userId, {
    kind: 'nicklist-collapsed-changed',
    networkId,
    target,
    bufferId: addr?.bufferId ?? resolveBuffer(userId, networkId, target)?.id ?? null,
    collapsed,
  });
}

export function onSetChannelNotifyAlways(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  const addr = verbBuffer(userId, msg);
  if (addr === null) return;
  const networkId = addr ? Number(addr.networkId) : Number(msg.networkId);
  const target = addr ? addr.target : typeof msg.target === 'string' ? msg.target : '';
  // DMs are covered by notifications.dm.enabled. kindForTarget, not a '#'
  // probe: '&', '+' and '!' channels carry it too.
  if (!networkId || kindForTarget(target) !== 'channel') return;
  setChannelNotifyAlways(userId, networkId, target, !!msg.notifyAlways);
  fanOut(userId, {
    kind: 'channel-notify-changed',
    networkId,
    target,
    bufferId: addr?.bufferId ?? resolveBuffer(userId, networkId, target)?.id ?? null,
    ...getChannelFlags(userId, networkId, target),
  });
}

export function onSetBufferRetention(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  // maxLines overrides data.retention.lines: 0 = unlimited (still
  // ceiling-clamped at enforcement), null/absent = inherit. Server
  // pseudo-buffers keep their lines in system_messages and cannot carry it.
  const addr = verbBuffer(userId, msg);
  if (addr === null) return;
  const networkId = addr ? Number(addr.networkId) : Number(msg.networkId);
  const target = addr ? addr.target : typeof msg.target === 'string' ? msg.target : '';
  if (!networkId || !target) return;
  const buf = resolveBuffer(userId, networkId, target);
  if (!buf || (buf.kind !== 'channel' && buf.kind !== 'dm')) return;
  let maxLines: number | null = null;
  if (msg.maxLines !== null && msg.maxLines !== undefined) {
    // The registry validator, so this verb accepts exactly what PATCH
    // /api/settings does.
    const v = validate('data.retention.lines', msg.maxLines);
    if (!v.ok || typeof v.value !== 'number') return;
    maxLines = v.value;
  }
  setBufferRetentionById(userId, buf.id, maxLines);
  // A lowered cap acts on the next tick, not the next insert.
  markBufferDirty(buf.id);
  fanOut(userId, {
    kind: 'buffer-retention-changed',
    networkId,
    target,
    bufferId: buf.id,
    maxLines,
  });
}

export function onSetBookmark(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  const messageId = Number(msg.messageId);
  if (!Number.isFinite(messageId) || messageId <= 0) return;
  // addBookmark enforces ownership in SQL; a foreign message is a no-op.
  const saved = addBookmark(userId, messageId);
  if (saved) {
    fanOut(userId, { kind: 'bookmark-updated', messageId, saved: true });
  }
}

export function onUnsetBookmark(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  const messageId = Number(msg.messageId);
  if (!Number.isFinite(messageId) || messageId <= 0) return;
  removeBookmark(userId, messageId);
  fanOut(userId, { kind: 'bookmark-updated', messageId, saved: false });
}
