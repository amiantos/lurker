// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Client frames that open, close and set the view state of buffers.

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
  // The channel reaches the case-folder and the key reaches encryptSecret;
  // neither takes a non-string, and this path has no verb to type it.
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
  // A clicked channel name — handleOpenBuffer resolves reopen-vs-join.
  // A WRITE: it reopens a closed row, mints a DM row, or JOINs, and now
  // announces that to the user's other devices. Filling in a shell is
  // `{type:'history', mode:'latest'}`, which reads and changes nothing.
  // The id form addresses an EXISTING row only — a buffer being minted
  // has no id yet, so the name form stays the mint/JOIN path.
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
  // Server pseudo-buffer can't be closed (it's the per-network log).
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
  // The app-scoped system buffer (#355) has no network — its read pointer
  // keys on a NULL network_id. Everything else needs a real network id.
  const networkId = addr ? addr.networkId : target === SYSTEM_TARGET ? null : Number(msg.networkId);
  if (networkId !== null && !networkId) return;
  const lastReadId = ircManager.markRead(userId, networkId, target, requested);
  broadcastReadState(userId, networkId, target, lastReadId, addr?.bufferId);
}

export function onClearBuffer(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  // /clear: anchor the marker at the current tail. Server-computed so
  // a message persisted between client send and server receive gets
  // hidden too — the user's intent is "everything visible right now."
  const addr = verbBuffer(userId, msg);
  if (addr === null) return;
  const networkId = addr ? Number(addr.networkId) : Number(msg.networkId);
  const target = addr ? addr.target : typeof msg.target === 'string' ? msg.target : '';
  if (!networkId || !target) return;
  const boundary = maxIdForBuffer(networkId, target);
  // Empty buffer: nothing to clear; don't write a no-op row.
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
  // Drop the clear marker so previously-hidden messages reappear.
  // Fired by the "Show earlier messages" affordance on the divider
  // and by `/clear off`.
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
  // Clamp every buffer's read pointer to its tail across all of this
  // user's networks. Skip buffers already at-or-past the tail so we
  // don't broadcast a no-op read-state to every tab.
  //
  // maxIdByBuffer returns every target with history, including closed
  // buffers. "Mark all read" means *all*, so we still clamp the read
  // pointer for a closed buffer (otherwise reopening it later resurfaces
  // the stale unread the user just cleared) — but we must NOT broadcast a
  // read-state for one that's closed-and-not-joined: the client would
  // re-materialize it and pop it back into the sidebar (#319). So clamp
  // first, then skip only the broadcast.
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
  // Server pseudo-buffer is the network header row, not a pinnable item.
  if (!networkId || !target || target.startsWith(':server:')) return;
  pinBuffer(userId, networkId, target);
  fanOut(userId, pinsChangedFrame(userId, networkId));
  // Pin implies unfavorite — the mirror of favorite⇒unpin (one placement
  // per buffer). Without it, pinning a favorited buffer would recreate
  // the invisible-pin state the favorite side just closed off.
  dropFavorite(userId, networkId, target);
  // Nor does a pin show in a category: it leaves that too (#1531).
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
  // `bufferIds` is the id-form alternative to `targets`. An id that
  // doesn't resolve to this user's buffer means the client's set is
  // stale — same as the name-form mismatch, so fall through to the
  // authoritative echo rather than dropping silently.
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
    // Set mismatch (concurrent pin/unpin from another tab landed before
    // this reorder). Echo the authoritative current order so the
    // originating client snaps back to truth instead of staying out of
    // sync.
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
  // Only channels have a nicklist; server/DM buffers are never tracked.
  // (The guard runs on the RESOLVED target, so the id form is policed
  // identically to the name form.)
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
  // Always-notify is a channel-level concept. DMs are blanket-controlled
  // by notifications.dm.enabled; server pseudo-buffers can't carry it.
  // kindForTarget, not a '#' probe: '&'/'+'/'!' channels carry it too.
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
  // Per-buffer override of data.retention.lines: a number sets it
  // (0 = explicitly unlimited here, still ceiling-clamped at
  // enforcement), null/absent clears it back to "inherit". Channels
  // and DMs both hold prunable history; server pseudo-buffers store
  // their lines elsewhere (system_messages) and can't carry it.
  const addr = verbBuffer(userId, msg);
  if (addr === null) return;
  const networkId = addr ? Number(addr.networkId) : Number(msg.networkId);
  const target = addr ? addr.target : typeof msg.target === 'string' ? msg.target : '';
  if (!networkId || !target) return;
  const buf = resolveBuffer(userId, networkId, target);
  if (!buf || (buf.kind !== 'channel' && buf.kind !== 'dm')) return;
  let maxLines: number | null = null;
  if (msg.maxLines !== null && msg.maxLines !== undefined) {
    // The registry knob's own validator — min/max/minNonzero in ONE
    // place, so this verb can never drift from what PATCH /api/settings
    // accepts. An invalid value is refused silently, like every other
    // malformed verb.
    const v = validate('data.retention.lines', msg.maxLines);
    if (!v.ok || typeof v.value !== 'number') return;
    maxLines = v.value;
  }
  setBufferRetentionById(userId, buf.id, maxLines);
  // A lowered cap should act on the next tick, not the next insert.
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
  // addBookmark enforces ownership at the SQL layer; an attempt to
  // bookmark a message from someone else's network is a silent no-op.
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
