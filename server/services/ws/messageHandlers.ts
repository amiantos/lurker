// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Client frames that send to IRC: lines, CTCP, raw commands, reactions.

import type { User } from '../../db/users.js';
import { type MessageEvent, redactSendTarget, redactionsForMessages } from '../../db/messages.js';
import { dccChatPeer, isDccChatTarget } from '../../../shared/channels.js';
import ircManager from '../irc/ircManager.js';
import { MAX_REACTION_SYNC_IDS, reactionsForMessages } from '../../db/reactions.js';
import { callVerb } from '../verbRegistry.js';
import {
  type LurkerWebSocket,
  type WsPayload,
  markupOf,
  decorateMessage,
  send,
  fanOut,
  runFishCommand,
  sayE2eRemoved,
  fishCommandFromRaw,
} from './wsHub.js';
import { rejectField } from './replies.js';

export function onSend(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  // Both share the same shape and the same WS-only echo on clientId.
  // The verb returns { ok, error? }; we translate to send-result on
  // behalf of the originating tab so its optimistic bubble can resolve.
  const verbName = msg.type === 'send' ? 'send_message' : 'send_action';
  let result: { ok: boolean; error?: string };
  try {
    result = callVerb(
      verbName,
      { userId, scope: 'read-write', transport: 'ws' },
      {
        networkId: msg.networkId,
        target: msg.target,
        text: msg.text,
        // IRCv3 reply (#993): the id of the line this answers.
        ...(Number.isInteger(msg.replyTo) ? { replyTo: msg.replyTo } : {}),
        ...markupOf(msg.markup),
      },
    ) as { ok: boolean; error?: string };
  } catch (err) {
    result = { ok: false, error: (err as NodeJS.ErrnoException).code || 'error' };
  }
  if (msg.clientId) {
    send(ws, {
      kind: 'send-result',
      clientId: msg.clientId,
      ok: !!result.ok,
      error: result.ok ? undefined : result.error,
    });
  }
}

export function onNotice(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  // The verb sends the NOTICE and publishes a self-copy that fans out to
  // every tab, so there's no optimistic bubble — but we still resolve the
  // originating tab's ACK on clientId (like send/action) so a not-connected
  // or validation failure surfaces as a toast instead of the input just
  // clearing with nothing happening.
  let result: { ok: boolean; error?: string };
  try {
    result = callVerb(
      'send_notice',
      { userId, scope: 'read-write', transport: 'ws' },
      {
        networkId: msg.networkId,
        target: msg.target,
        text: msg.text,
        ...markupOf(msg.markup),
      },
    ) as { ok: boolean; error?: string };
  } catch (err) {
    result = { ok: false, error: (err as NodeJS.ErrnoException).code || 'error' };
  }
  if (msg.clientId) {
    send(ws, {
      kind: 'send-result',
      clientId: msg.clientId,
      ok: !!result.ok,
      error: result.ok ? undefined : result.error,
    });
  }
}

export function onE2e(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  // RPE2E (#382) was removed in 2.9.0. A client that still has the
  // command (an app, a tab from before the update) is told so where it
  // typed it, and pointed at what took its place.
  const networkId = msg.networkId == null ? NaN : Number(msg.networkId);
  if (!Number.isFinite(networkId) || networkId <= 0) return;
  sayE2eRemoved(ws, userId, networkId, typeof msg.target === 'string' ? msg.target : '');
}

export function onFish(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  // FiSH keys (#1607): /setkey, /delkey, /showkey, /keyx. `target` is the
  // name the key is for; the answer is a status line in `issuingTarget`,
  // the buffer it was typed in.
  const networkId = msg.networkId == null ? NaN : Number(msg.networkId);
  const name = typeof msg.target === 'string' ? msg.target.trim() : '';
  const issuing = typeof msg.issuingTarget === 'string' ? msg.issuingTarget : name;
  if (!Number.isFinite(networkId) || networkId <= 0) return;
  runFishCommand(ws, userId, networkId, String(msg.action), name, msg.key, issuing);
}

export function onCtcp(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  // Outbound CTCP request (/ctcp <nick> <type> [args], /ping <nick>, #263).
  // The cell frames + sends it, echoes locally, and routes the reply back
  // to `issuingTarget`. Like /e2e it needs a live connection, so on a
  // disconnected network we surface that to the issuing buffer.
  const networkId = msg.networkId == null ? NaN : Number(msg.networkId);
  const ctcpTarget = typeof msg.target === 'string' ? msg.target.trim() : '';
  const ctcpType = typeof msg.ctcpType === 'string' ? msg.ctcpType.trim() : '';
  const ctcpArgs = typeof msg.args === 'string' ? msg.args : '';
  const issuingTarget = typeof msg.issuingTarget === 'string' ? msg.issuingTarget : '';
  if (!Number.isFinite(networkId) || networkId <= 0 || !ctcpTarget || !ctcpType) return;
  // A `=nick` DCC chat is a buffer, not a nick, and CTCP rides IRC — so
  // ircManager refuses it. Say why here, where it can be said: its false
  // alone would read as "this network isn't connected".
  //
  // ⚠ No command name on the line. `/ping bob` and `/ctcp bob PING` send
  // the same frame, so this can't tell which was typed; the suggestion
  // follows the frame instead, and is right for either.
  //
  // ⚠ It carries the arguments over, and offers `/ping` only for a PING
  // that had none: `/ping` sends a fresh timestamp, so for
  // `/ctcp =bob PING 12345` it would be a different request.
  if (isDccChatTarget(ctcpTarget)) {
    const peer = dccChatPeer(ctcpTarget);
    const args = ctcpArgs.trim();
    const suggestion =
      ctcpType.toUpperCase() === 'PING' && !args
        ? `/ping ${peer}`
        : `/ctcp ${peer} ${ctcpType}${args ? ` ${args}` : ''}`;
    // Only a peer that is a nick gets a suggestion. `==bob` peels to `=bob`,
    // which this same check would refuse; a bare `=` peels to nothing.
    const instead =
      peer && !isDccChatTarget(peer) ? ` CTCP goes over IRC, so use ${suggestion}.` : '';
    const evt = {
      type: 'ctcp',
      level: 'warn',
      networkId,
      target: issuingTarget,
      text: `${ctcpTarget} is a DCC chat, not a nick.${instead}`,
      time: new Date().toISOString(),
      self: false,
    } as unknown as MessageEvent;
    fanOut(userId, { ...decorateMessage(userId, evt), kind: 'irc' });
    return;
  }
  const ok = ircManager.ctcpRequest(
    userId,
    networkId,
    issuingTarget,
    ctcpTarget,
    ctcpType,
    ctcpArgs,
  );
  if (!ok) {
    // Name the command the user actually typed (/ping rides this same path).
    const cmdName = ctcpType.toUpperCase() === 'PING' ? '/ping' : '/ctcp';
    const evt = {
      type: 'ctcp',
      level: 'warn',
      networkId,
      target: issuingTarget,
      text: `${cmdName}: this network isn’t connected`,
      time: new Date().toISOString(),
      self: false,
    } as unknown as MessageEvent;
    fanOut(userId, { ...decorateMessage(userId, evt), kind: 'irc' });
  }
}

export function onE2eExport(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  // Keyring portability went with RPE2E (2.9.0). Answered, so a client
  // that asks is not left waiting.
  send(ws, {
    kind: msg.type === 'e2e-export' ? 'e2eExport' : 'e2eImport',
    ok: false,
    reason: '/e2e was removed in Lurker 2.9.0',
  });
}

export function onRaw(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  // raw() scrubs the line with a string replace; a number here threw.
  if (typeof msg.line !== 'string') {
    rejectField(ws, msg, 'line');
    return;
  }
  // `/e2e` typed in a client that no longer has the command arrives as
  // a raw line. It is answered here and not sent: the network would
  // only say it knows no such command.
  if (/^\s*e2e(\s|$)/i.test(msg.line)) {
    const typedIn = typeof msg.issuingTarget === 'string' ? msg.issuingTarget : '';
    sayE2eRemoved(ws, userId, msg.networkId as number, typedIn.startsWith(':') ? '' : typedIn);
    return;
  }
  if (
    fishCommandFromRaw(
      ws,
      userId,
      msg.networkId as number,
      msg.line,
      typeof msg.issuingTarget === 'string' ? msg.issuingTarget : undefined,
    )
  ) {
    return;
  }
  {
    const conn = ircManager.getConnection(userId, msg.networkId as number);
    if (!conn) return;
    // Where it was typed, so an error that names no channel or nick can
    // be said there (#816).
    conn.raw(msg.line, 'user', {
      issuingTarget: typeof msg.issuingTarget === 'string' ? msg.issuingTarget : undefined,
      // The client shows this WHOIS's reply itself (docs §7.5).
      profile: msg.profile === true,
    });
  }
}

export function onTyping(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  if (typeof msg.target !== 'string' || typeof msg.state !== 'string') {
    rejectField(ws, msg, typeof msg.target !== 'string' ? 'target' : 'state');
    return;
  }
  ircManager.typing(userId, msg.networkId as number, msg.target, msg.state);
}

export function onReact(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  // React to (or, with `remove`, unreact from) one stored line. Nothing is
  // written or echoed here: the network's echo comes back as a `reaction`
  // frame, and a refusal (no msgid, network can't carry it, value out of
  // bounds) is silence — the client never renders a reaction optimistically.
  const messageId = Number(msg.messageId);
  if (!Number.isFinite(messageId) || messageId <= 0) return;
  if (typeof msg.value !== 'string') return;
  ircManager.react(userId, messageId, msg.value, msg.remove === true);
}

export function onRedact(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  // Delete one stored line (#1013): a REDACT to the network, which
  // answers with its own REDACT (applied, fanned out as
  // `message-redacted`) or a FAIL REDACT (an error in the buffer).
  // Nothing is written or echoed here, as with `react`.
  const messageId = Number(msg.messageId);
  if (!Number.isFinite(messageId) || messageId <= 0) return;
  const reason = typeof msg.reason === 'string' ? msg.reason.slice(0, 400) : undefined;
  // The user confirmed a delete, so a request that can't even go out is
  // said, in the line's buffer, the way a refusal from the network is.
  // Unlike a reaction, where silence is the rule: nobody confirms those.
  const dest = redactSendTarget(userId, messageId);
  if (!dest) {
    send(ws, { kind: 'error', text: "Couldn't delete the message: it has no message id" });
    return;
  }
  if (!ircManager.redact(userId, messageId, reason)) {
    send(ws, {
      kind: 'error',
      networkId: dest.networkId,
      target: dest.target,
      text: "Couldn't delete the message: not connected, or this network can't delete messages",
    });
  }
}

export function onSyncReactions(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  // A resumed client re-reading the reactions on lines it already holds
  // (reactions.ts reactionsForMessages says why). Answered to this socket
  // only, with every id asked about — an id with none standing is how a
  // removal made while it was away reaches it.
  if (!Array.isArray(msg.messageIds)) return;
  const ids = (msg.messageIds as unknown[])
    .map(Number)
    .filter((n) => Number.isInteger(n) && n > 0)
    .slice(0, MAX_REACTION_SYNC_IDS);
  if (ids.length === 0) return;
  const found = reactionsForMessages(userId, ids);
  // And the lines among them deleted meanwhile (#1013): a deletion's
  // frame was lost the same way a reaction's was. Additive on the frame.
  const deleted = redactionsForMessages(userId, ids);
  send(ws, {
    kind: 'reactions-sync',
    messageIds: ids,
    reactions: Object.fromEntries(found),
    redactions: Object.fromEntries(deleted),
  });
}

// The experimental reply threads were removed in 2.9.0. A tab left open
// across the upgrade may still ask: answered empty, in the shapes it
// knows, so its panel is not left waiting; a read pointer is dropped.
export function onThread(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  send(ws, {
    kind: 'thread',
    bufferId: typeof msg.bufferId === 'number' ? msg.bufferId : null,
    rootMsgid: typeof msg.rootMsgid === 'string' ? msg.rootMsgid : null,
    token: msg.token ?? null,
    root: null,
    replies: [],
    truncated: false,
  });
}

export function onThreads(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  send(ws, {
    kind: 'threads',
    bufferId: typeof msg.bufferId === 'number' ? msg.bufferId : null,
    token: msg.token ?? null,
    threads: [],
  });
}

export function onSearch(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  // Removed in protocol version 2 (#799); search is GET /api/search. What
  // stays is the answer: with the request's `token`, so a client that
  // still sends this and waits on a token-matched reply stops waiting.
  send(ws, {
    kind: 'error',
    text: 'search moved to GET /api/search',
    code: 'search_removed',
    token: msg.token ?? null,
  });
}
