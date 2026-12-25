// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Client frames for scrollback, input history and drafts.

import type { User } from '../../db/users.js';
import { asPageUnit } from '../../../shared/eventFilter.js';
import { parseDraftReplyRef } from '../../../shared/replies.js';
import draftsService from '../draftsService.js';
import { parseDraftGuard } from '../draftsService.js';
import {
  listMessagesCounted,
  listMessagesAround,
  hasOlderRow,
  hasNewerRow,
  listSpeakers,
} from '../../db/messages.js';
import { addEntry as addInputHistory, inputHistoryFields } from '../../db/inputHistory.js';
import { getBuffer } from '../../db/buffers.js';
import { resolveBuffer } from '../../db/bufferResolve.js';
import { ownsNetwork } from '../../db/networks.js';
import { callVerb } from '../verbRegistry.js';
import {
  type LurkerWebSocket,
  type WsPayload,
  bufferNotifyAlways,
  decorateMessage,
  SYSTEM_TARGET,
  INPUT_HISTORY_SLICE,
  buildSystemHistoryReply,
  verbBuffer,
  send,
  sendNames,
  fanOut,
} from './wsHub.js';
import { ackDraft } from './replies.js';

export function onInputHistoryAdd(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  const addr = verbBuffer(userId, msg);
  if (addr === null) return;
  const networkId = addr ? Number(addr.networkId) : Number(msg.networkId);
  const target = addr ? addr.target : typeof msg.target === 'string' ? msg.target : '';
  const text = typeof msg.text === 'string' ? msg.text : '';
  if (!networkId || !target || !text) return;
  // The line this one was sent as a reply to: recalled, it's a reply again.
  const reply = addInputHistory(
    userId,
    networkId,
    target,
    text,
    parseDraftReplyRef(msg.reply) ?? null,
  );
  // The originating socket already added it optimistically.
  fanOut(
    userId,
    {
      kind: 'input-history-added',
      networkId,
      target,
      bufferId: addr?.bufferId ?? resolveBuffer(userId, networkId, target)?.id ?? null,
      text,
      reply,
    },
    { exceptWs: ws },
  );
}

export function onDraftSet(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  const addr = verbBuffer(userId, msg);
  if (addr === null) {
    ackDraft(ws, msg);
    return;
  }
  const networkId = addr ? Number(addr.networkId) : Number(msg.networkId);
  const target = addr ? addr.target : typeof msg.target === 'string' ? msg.target : '';
  const body = typeof msg.body === 'string' ? msg.body : '';
  if (!networkId || !target || target.startsWith(':server:')) {
    ackDraft(ws, msg);
    return;
  }
  ackDraft(
    ws,
    msg,
    networkId,
    target,
    draftsService.set(
      userId,
      networkId,
      target,
      body,
      parseDraftReplyRef(msg.reply),
      ws,
      parseDraftGuard(msg),
    ),
  );
}

export function onDraftClear(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  const addr = verbBuffer(userId, msg);
  if (addr === null) {
    ackDraft(ws, msg);
    return;
  }
  const networkId = addr ? Number(addr.networkId) : Number(msg.networkId);
  const target = addr ? addr.target : typeof msg.target === 'string' ? msg.target : '';
  if (!networkId || !target) {
    ackDraft(ws, msg);
    return;
  }
  ackDraft(
    ws,
    msg,
    networkId,
    target,
    draftsService.clear(userId, networkId, target, ws, parseDraftGuard(msg)),
  );
}

export function onHistory(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  const histAddr = verbBuffer(userId, msg);
  if (histAddr === null) return;
  const histNetworkId = histAddr ? (histAddr.networkId as number) : (msg.networkId as number);
  let histTarget = histAddr ? histAddr.target : (msg.target as string);

  // The system buffer is app-scoped with no network. Reply shapes match the
  // network path (#355).
  if ((histAddr ? histAddr.networkId : msg.networkId) == null && histTarget === SYSTEM_TARGET) {
    send(ws, buildSystemHistoryReply(userId, msg));
    return;
  }

  // History reads the DB only, so an offline network still serves it.
  if (!ownsNetwork(userId, histNetworkId)) {
    send(ws, { kind: 'error', text: 'unknown network' });
    return;
  }
  // messages.target is BINARY-collated and keeps the network's casing, so fold
  // the caller's casing to the row's. A client can hold a key built before the
  // row existed. No row (a :server: pseudo-buffer, or a target with history but
  // no row) falls through to what was asked.
  const histRow = getBuffer(userId, histNetworkId, histTarget);
  histTarget = histRow?.target ?? histTarget;
  // Channel members go once per socket, ahead of the page (#1292).
  sendNames(ws, userId, histNetworkId, histTarget);
  const limit = Math.min(Math.max(Number(msg.limit) || 100, 1), 500);
  const mode = typeof msg.mode === 'string' ? msg.mode : 'before';
  // What `limit` counts (#10, #666). A request field because only the client
  // knows whether it folds presence runs; an unknown value falls back to the default.
  const countBy = asPageUnit(msg.countBy);
  const token = msg.token ?? null;
  const speakers = listSpeakers(histNetworkId, histTarget);
  const baseReply = {
    kind: 'history',
    networkId: histNetworkId,
    target: histTarget,
    bufferId: histAddr?.bufferId ?? histRow?.id ?? null,
    mode,
    token,
    speakers,
  };
  const histNotifyAlways = bufferNotifyAlways(userId, histNetworkId, histTarget);

  if (mode === 'around') {
    // :server: pseudo-buffers carry no jumpable per-message anchors.
    if (histTarget.startsWith(':server:')) {
      send(ws, { kind: 'error', text: 'cannot jump in server buffer' });
      return;
    }
    const anchorId = Number(msg.anchorId);
    if (!Number.isInteger(anchorId) || anchorId <= 0) {
      send(ws, { kind: 'error', text: 'invalid anchorId' });
      return;
    }
    // `limit` caps each side, so the slice tops out at 2*limit + 1.
    const halfLimit = limit;
    const slice = listMessagesAround(
      histNetworkId,
      histTarget,
      anchorId,
      halfLimit,
      countBy,
      msg.nearest === true,
    );
    const events = slice.events.map((e) => decorateMessage(userId, e, histNotifyAlways));
    send(ws, {
      ...baseReply,
      anchorId,
      events,
      hasMoreOlder: slice.hasMoreOlder,
      hasMoreNewer: slice.hasMoreNewer,
      anchorMissing: 'anchorMissing' in slice ? !!slice.anchorMissing : false,
      // Back-compat with any existing 'before'-mode reader.
      hasMore: slice.hasMoreOlder,
      before: null,
    });
    return;
  }

  if (mode === 'after') {
    const afterId = Number(msg.afterId);
    if (!Number.isInteger(afterId) || afterId < 0) {
      send(ws, { kind: 'error', text: 'invalid afterId' });
      return;
    }
    const rows = listMessagesCounted(histNetworkId, histTarget, countBy, { afterId, limit });
    const events = rows.map((e) => decorateMessage(userId, e, histNotifyAlways));
    const newestId = events.length ? events[events.length - 1].id : afterId;
    send(ws, {
      ...baseReply,
      afterId,
      events,
      hasMoreNewer: hasNewerRow(histNetworkId, histTarget, newestId),
      hasMoreOlder: true, // the caller already holds older context
      hasMore: true,
      before: null,
    });
    return;
  }

  if (mode === 'latest') {
    // Also hydrates a shell on first open. Fresh-connect shells omit inputHistory,
    // so this is the only place a reloaded client gets its recall back.
    const rows = listMessagesCounted(histNetworkId, histTarget, countBy, { limit });
    const events = rows.map((e) => decorateMessage(userId, e, histNotifyAlways));
    const oldestId = events.length ? events[0].id : 0;
    send(ws, {
      ...baseReply,
      events,
      hasMoreOlder: oldestId > 0 && hasOlderRow(histNetworkId, histTarget, oldestId),
      hasMoreNewer: false,
      hasMore: oldestId > 0 && hasOlderRow(histNetworkId, histTarget, oldestId),
      before: null,
      ...inputHistoryFields(userId, histNetworkId, histTarget, INPUT_HISTORY_SLICE),
    });
    return;
  }

  // The recent_messages verb is shared with MCP.
  const before = msg.before ? Number(msg.before) : undefined;
  let result: { messages: WsPayload[]; hasOlder: boolean };
  try {
    result = callVerb(
      'recent_messages',
      { userId, scope: 'read-write', transport: 'ws' },
      {
        networkId: histNetworkId,
        target: histTarget,
        before,
        limit,
        countBy,
      },
    ) as { messages: WsPayload[]; hasOlder: boolean };
  } catch (err) {
    console.warn(`[wsHub] history fetch failed for ${histNetworkId}/${histTarget}:`, err);
    send(ws, { kind: 'error', text: 'history fetch failed' });
    return;
  }
  send(ws, {
    ...baseReply,
    before: msg.before || null,
    events: result.messages,
    hasMoreOlder: result.hasOlder,
    hasMoreNewer: false,
    hasMore: result.hasOlder,
  });
}
