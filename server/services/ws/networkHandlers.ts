// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Client frames about a network or the people on it: presence, away, modes,
// notes, ignores.

import type { User } from '../../db/users.js';
import ircManager from '../ircManager.js';
import { resolveAwayScope } from '../ircManager.js';
import ignoreRulesService from '../ignoreRulesService.js';
import { parseIgnoreInput, maskToRuleInput } from '../ignoreRuleInput.js';
import { evaluatePresence } from '../presence.js';
import { ownsNetwork, setNetworkCollapsed, setNetworkHideMuted } from '../../db/networks.js';
import * as chanlistDb from '../../db/chanlist.js';
import { callVerb } from '../verbRegistry.js';
import {
  type LurkerWebSocket,
  type WsPayload,
  CHANNEL_MODAL_VERBS,
  verbBuffer,
  send,
  sendNames,
  fanOut,
  fanOutIgnoreList,
  isWholeBufferMuteRule,
  refreshDmReadState,
} from '../wsHub.js';
import { rejectField } from './replies.js';

export function onPresence(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  const next = !!msg.visible;
  const prev = ws.presence?.visible === true;
  ws.presence = { visible: next };
  if (next !== prev) evaluatePresence(userId);
}

export function onNames(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  // The channel's list from the server's own state — no IRC traffic — for a
  // client that needs it without hydrating the buffer: Channel Settings on a
  // channel never opened, a nicklist left behind by some path the memo did
  // not cover (lurker#1292). Always answered (`force`), with the same
  // `names` frame; nothing for a channel the connection is not in, which
  // the client already renders as parted.
  const addr = verbBuffer(userId, msg);
  if (addr === null) return;
  const namesNetworkId = addr ? Number(addr.networkId) : Number(msg.networkId);
  const namesTarget = addr ? addr.target : msg.target;
  if (!Number.isInteger(namesNetworkId) || !ownsNetwork(userId, namesNetworkId)) {
    rejectField(ws, msg, 'networkId');
    return;
  }
  if (typeof namesTarget !== 'string' || !namesTarget) {
    rejectField(ws, msg, 'target');
    return;
  }
  sendNames(ws, userId, namesNetworkId, namesTarget, { force: true });
}

export function onPing(ws: LurkerWebSocket): void {
  // The cheapest request with a guaranteed reply, to this socket alone.
  // A page back on screen asks it to learn whether its socket is still
  // there: a mobile OS kills a backgrounded page's connection without
  // always telling it (#1519). Not the WS-level heartbeat, which a
  // browser answers on its own and a page cannot see.
  send(ws, { kind: 'pong' });
}

export function onSaveLogin(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  // `/save` (#1412): keep the NickServ login this connection just offered
  // as the network's own. A network that isn't connected has none.
  const networkId = Number(msg.networkId);
  const conn = ircManager.getConnection(userId, networkId);
  const where = typeof msg.issuingTarget === 'string' ? msg.issuingTarget : undefined;
  if (conn?.saveLoginOffer(where)) ircManager.networkChanged(userId, networkId);
}

export function onProbePresence(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  // Client just activated a DM — refresh its presence cache so the
  // banner/sidebar dim reflect current state rather than whatever stale
  // value was last broadcast. The whois reply is silent (no server-
  // buffer dump); just the side effect of updating presence.
  if (!msg.networkId) return;
  const nick = typeof msg.nick === 'string' ? msg.nick : '';
  if (!nick) return;
  ircManager.probePresence(userId, msg.networkId as number, nick);
}

export function onChanlistSearch(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  const networkId = Number(msg.networkId);
  if (!networkId || !ownsNetwork(userId, networkId)) {
    send(ws, { kind: 'error', text: 'network not accessible' });
    return;
  }
  const query = typeof msg.query === 'string' ? msg.query : '';
  const sortBy = msg.sortBy === 'name' ? 'name' : 'users';
  const sortDir = msg.sortDir === 'asc' ? 'asc' : 'desc';
  const offset = Math.max(Number(msg.offset) || 0, 0);
  const limit = Math.min(Math.max(Number(msg.limit) || 200, 1), 500);
  const { rows, total } = chanlistDb.searchChannels(networkId, {
    query,
    sortBy,
    sortDir,
    offset,
    limit,
  });
  const meta = chanlistDb.getMeta(networkId);
  send(ws, {
    kind: 'chanlist-result',
    networkId,
    query,
    sortBy,
    sortDir,
    offset,
    limit,
    rows,
    total,
    fetchedAt: meta.fetchedAt,
    inProgress: meta.inProgress,
    totalCount: meta.totalCount,
  });
}

export function onAway(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  // `networkId` is the network the command was typed on; `all` is its
  // -all (true) or -one (false) flag. See resolveAwayScope.
  const scope = resolveAwayScope(
    userId,
    msg.networkId as number | null | undefined,
    typeof msg.all === 'boolean' ? msg.all : undefined,
  );
  // Empty/whitespace-only message → treat as /back (idiomatic IRC).
  if (msg.type === 'away' && msg.message != null && typeof msg.message !== 'string') {
    rejectField(ws, msg, 'message');
    return;
  }
  const message = msg.type === 'away' && typeof msg.message === 'string' ? msg.message.trim() : '';
  if (!message) ircManager.clearAway(userId, scope, { autoSet: false });
  else ircManager.setAway(userId, scope, message, { autoSet: false });
}

export function onSetNetworkCollapsed(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  // Sidebar view state (#1432), synced so a folded network is folded on
  // every device. The UPDATE is its own ownership check.
  const networkId = Number(msg.networkId);
  if (!Number.isInteger(networkId)) return;
  // A frame without the value says nothing; it must not unfold.
  if (typeof msg.collapsed !== 'boolean') return;
  const collapsed = msg.collapsed;
  if (!setNetworkCollapsed(networkId, userId, collapsed)) return;
  fanOut(userId, { kind: 'network-collapsed-changed', networkId, collapsed });
}

export function onSetNetworkHideMuted(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  // Sidebar view state (#1034), synced like the fold above.
  const networkId = Number(msg.networkId);
  if (!Number.isInteger(networkId)) return;
  if (typeof msg.hideMuted !== 'boolean') return;
  const hideMuted = msg.hideMuted;
  if (!setNetworkHideMuted(networkId, userId, hideMuted)) return;
  fanOut(userId, { kind: 'network-hide-muted-changed', networkId, hideMuted });
}

// The channel modal (#727). Each result rides the send-result ACK with the
// verb's whole answer as `data`: the list's entries, or how many MODE
// lines went out. get-mode-list waits for the server, so it answers late.
// set-topic is the modal's topic Save: unlike a `raw` TOPIC it says when
// the network is down, rather than dropping the line.
export function onGetModeList(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  const [verbName, input] = CHANNEL_MODAL_VERBS[msg.type as keyof typeof CHANNEL_MODAL_VERBS](msg);
  const clientId = msg.clientId;
  void (async () => {
    let result: { ok: boolean; error?: string };
    try {
      result = (await callVerb(
        verbName,
        { userId, scope: 'read-write', transport: 'ws' },
        input,
      )) as { ok: boolean; error?: string };
    } catch (err) {
      result = { ok: false, error: (err as NodeJS.ErrnoException).code || 'error' };
    }
    if (!clientId) return;
    send(ws, {
      kind: 'send-result',
      clientId,
      ok: !!result.ok,
      error: result.ok ? undefined : result.error,
      data: result,
    });
  })();
}

export function onSetNickNote(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  // Verb owns the 4 KB cap, the empty-string-deletes rule, and the
  // fanOut to other open tabs. WS handler is now a thin delegator —
  // identical behavior whether the change came from this tab or MCP.
  try {
    callVerb(
      'set_nick_note',
      { userId, scope: 'read-write', transport: 'ws' },
      {
        networkId: msg.networkId,
        nick: msg.nick,
        note: msg.note,
      },
    );
  } catch (_) {
    /* boundary already filtered bad networkId; ignore */
  }
}

export function onSetNickMetadata(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  // Metadata set on somebody else (#1449). The verb vets the value and
  // fans the nick's record out; a refused one changes nothing.
  try {
    callVerb(
      'set_nick_metadata',
      { userId, scope: 'read-write', transport: 'ws' },
      {
        networkId: msg.networkId,
        nick: msg.nick,
        key: msg.key,
        ...(msg.reset === true ? { reset: true } : { value: msg.value }),
      },
    );
  } catch (_) {
    /* a bad key or value: nothing saved, nothing to echo */
  }
}

export function onSetRelayBot(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  // Relay-bot mark (#277). Same thin-delegator shape as set-nick-note:
  // the verb owns validation, the mark/unmark + custom-pattern logic, and
  // the relay-bot-updated fanOut to every open tab.
  try {
    callVerb(
      'set_relay_bot',
      { userId, scope: 'read-write', transport: 'ws' },
      {
        networkId: msg.networkId,
        nick: msg.nick,
        marked: msg.marked,
        pattern: msg.pattern,
        continuationBytes: msg.continuationBytes,
        ...(typeof msg.source === 'string' ? { source: msg.source } : {}),
      },
    );
  } catch (_) {
    /* boundary already filtered bad networkId; ignore */
  }
}

export function onAddIgnore(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  // null networkId = a global rule (every network); a positive number
  // scopes it to one. `null` is a valid scope, so distinguish it from a
  // malformed/missing id rather than the old truthiness check.
  const networkId = msg.networkId == null ? null : Number(msg.networkId);
  if (networkId !== null && !(networkId > 0)) return;
  // New clients send a full `rule` object; the quick-ignore modal and
  // older clients send a bare `mask` string (an ALL-level rule).
  const input =
    msg.rule !== undefined
      ? parseIgnoreInput(msg.rule)
      : typeof msg.mask === 'string'
        ? maskToRuleInput(msg.mask)
        : null;
  if (!input) return;
  // The client parser pre-validates; a server-side rejection (bad regex /
  // levels) just doesn't add and skips the fan-out. add() invalidates the
  // compiled cache so the insert path sees the new rule immediately.
  const result = ircManager.addIgnore(userId, networkId, input);
  if (!result.ok) return;
  fanOutIgnoreList(userId, networkId);
  // A new whole-buffer mute moves its DMs' highlight counts (#1192).
  if (isWholeBufferMuteRule(input)) refreshDmReadState(userId, networkId);
}

export function onRemoveIgnore(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  const networkId = msg.networkId == null ? null : Number(msg.networkId);
  if (networkId !== null && !(networkId > 0)) return;
  const id = typeof msg.id === 'number' ? msg.id : undefined;
  const mask = typeof msg.mask === 'string' && msg.mask.trim() ? msg.mask.trim() : undefined;
  if (id === undefined && mask === undefined) return;
  // Read the rule's shape before it goes: only a whole-buffer mute moves a
  // DM's highlight count (#1192). A by-mask delete names a sender, which is
  // never that shape, so it skips the re-serve without a lookup.
  const removingMute =
    id !== undefined &&
    (networkId == null
      ? ignoreRulesService.listGlobal(userId)
      : ignoreRulesService.list(userId, networkId)
    ).some((r) => r.id === id && isWholeBufferMuteRule(r));
  ircManager.removeIgnore(userId, networkId, { id, mask });
  // A by-mask delete on a network scope clears matching globals AND that
  // network's rules (removeByMask spans both), so refresh both buckets.
  // by-id, or a global-scoped delete, touches just one.
  if (mask !== undefined && networkId !== null) {
    fanOutIgnoreList(userId, null);
    fanOutIgnoreList(userId, networkId);
  } else {
    fanOutIgnoreList(userId, networkId);
  }
  if (removingMute) refreshDmReadState(userId, networkId);
}
