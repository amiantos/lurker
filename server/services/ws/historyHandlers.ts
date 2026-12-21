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
} from '../wsHub.js';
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
  // Other tabs/devices need this for cross-client up-arrow consistency.
  // The originating socket already added it optimistically, so skip it
  // to avoid a duplicate append.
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

  // System buffer: app-scoped, no IRC connection — dispatch to the
  // system_messages keyset access. Reply shapes match the network path
  // below exactly, so the client's history handlers are identical (#355).
  if ((histAddr ? histAddr.networkId : msg.networkId) == null && histTarget === SYSTEM_TARGET) {
    send(ws, buildSystemHistoryReply(userId, msg));
    return;
  }

  // History is DB-backed and connection-independent (every mode below reads
  // by (networkId, target) only). Ownership was already enforced at the
  // handleClientMessage boundary, so we no longer require a LIVE connection
  // here — a disconnected/offline network can still serve its history. This
  // is what lets offline buffers ship as shells and hydrate on open
  // (reattachToLive), and it fixes offline scroll-back, which previously
  // errored "network not connected".
  if (!ownsNetwork(userId, histNetworkId)) {
    send(ws, { kind: 'error', text: 'unknown network' });
    return;
  }
  // Resolve the caller's casing to the row's, the way `open-buffer` always
  // has. IRC target names are case-insensitive, but `messages.target` is
  // BINARY-collated TEXT and rows keep whatever casing the network handed
  // us (`#idleRPG` stays `#idleRPG` — foldBufferCase.ts:26), so an exact
  // match against a divergently-cased request finds NOTHING. That reads as
  // an empty buffer with `hasMoreOlder:false`: hydrated, permanently blank,
  // and unpageable.
  //
  // Newly load-bearing because hydration moved onto this verb: a client can
  // legitimately hold a key it built before the row existed (iOS synthesizes
  // one from the typed name when joining, and the row arrives later with the
  // server's casing), and its store folds case so the two never look
  // different to it. The registry lookup folds; no row (a `:server:`
  // pseudo-buffer, or a target with history but no row) falls through to
  // what was asked. See feedback_irc_target_case_insensitive.
  const histRow = getBuffer(userId, histNetworkId, histTarget);
  histTarget = histRow?.target ?? histTarget;
  // The channel's members, once per socket, ahead of whichever page this
  // is (lurker#1292).
  sendNames(ws, userId, histNetworkId, histTarget);
  const limit = Math.min(Math.max(Number(msg.limit) || 100, 1), 500);
  const mode = typeof msg.mode === 'string' ? msg.mode : 'before';
  // What `limit` counts (#10). 'renderable' sizes the page in the unit the
  // reader perceives — consolidatable presence churn rides along for free
  // instead of eating the budget — so one fetch fills a screen even on a
  // channel that just came back from a netsplit. Default is today's
  // behavior; an unknown value degrades to it rather than erroring, since
  // this is an additive field an older client simply never sends.
  //
  // Only the CLIENT knows whether it actually folds those runs (web gates
  // on chat.consolidate_joins), which is why this is a request field and
  // not a server-side default: for a client rendering every event as its
  // own line, 'event' is already the right unit. 'chat' is the same
  // argument one rung further for a client on the `none` event tier (#666),
  // which draws no event rows at all.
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
  // Every mode below pages ONE buffer, so the notify-always answer is
  // constant across whichever slice we ship (#679).
  const histNotifyAlways = bufferNotifyAlways(userId, histNetworkId, histTarget);

  if (mode === 'around') {
    // Detached jump path. The DB lookup enforces (networkId, target);
    // we reject :server: pseudo-buffers up front since they don't carry
    // jumpable per-message anchors.
    if (histTarget.startsWith(':server:')) {
      send(ws, { kind: 'error', text: 'cannot jump in server buffer' });
      return;
    }
    const anchorId = Number(msg.anchorId);
    if (!Number.isInteger(anchorId) || anchorId <= 0) {
      send(ws, { kind: 'error', text: 'invalid anchorId' });
      return;
    }
    // halfLimit caps each side at the request's limit (default 100,
    // clamped 1..500). Total slice length tops out at 2*limit + 1.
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
      hasMoreOlder: true, // caller already had older context; unchanged.
      hasMore: true,
      before: null,
    });
    return;
  }

  if (mode === 'latest') {
    // Return-to-present reattach — also the path that HYDRATES a shell on
    // first open. Equivalent to the implicit initial backlog (`limit` rows,
    // newest, no `before`); ships hasMoreOlder so the client can resume
    // upward paging cleanly, plus inputHistory so up-arrow recall is
    // restored for a shell (fresh-connect shells omit it, so this is the
    // only place a reloaded client gets its per-buffer recall back).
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

  // 'before' (default, legacy). Delegates to the recent_messages verb —
  // shared with MCP — and wraps the value in the WS history reply shape
  // (mode/token/speakers + historical hasMore alias).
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
    // Named in the log: the client gets a generic refusal and cannot say why.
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
