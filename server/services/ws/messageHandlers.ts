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
  withBufferId,
} from './wsHub.js';
import { rejectField } from './replies.js';
import { noteSent, wasSent } from './sentClientIds.js';
import { sendKeyOf, withSendKey } from '../irc/sendKey.js';

// A chat line sent again under an idempotency key already taken: the client
// lost its socket before the ack (sentClientIds.ts). Answered as it was, and
// not sent.
function answerRepeat(ws: LurkerWebSocket, userId: number, msg: WsPayload): boolean {
  if (!wasSent(userId, msg.idempotencyKey)) return false;
  send(ws, { kind: 'send-result', clientId: msg.clientId, ok: true });
  return true;
}

export function onSend(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  const verbName = msg.type === 'send' ? 'send_message' : 'send_action';
  if (answerRepeat(ws, userId, msg)) return;
  let result: { ok: boolean; error?: string };
  try {
    result = withSendKey(sendKeyOf(msg.idempotencyKey), () =>
      callVerb(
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
      ),
    ) as { ok: boolean; error?: string };
  } catch (err) {
    result = { ok: false, error: (err as NodeJS.ErrnoException).code || 'error' };
  }
  // Only a line that was taken: a refusal is the client's to try again.
  if (result.ok) noteSent(userId, msg.idempotencyKey);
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
  // A notice has no optimistic bubble; the ACK is what lets a failure
  // surface as a toast.
  if (answerRepeat(ws, userId, msg)) return;
  let result: { ok: boolean; error?: string };
  try {
    result = withSendKey(sendKeyOf(msg.idempotencyKey), () =>
      callVerb(
        'send_notice',
        { userId, scope: 'read-write', transport: 'ws' },
        {
          networkId: msg.networkId,
          target: msg.target,
          text: msg.text,
          ...markupOf(msg.markup),
        },
      ),
    ) as { ok: boolean; error?: string };
  } catch (err) {
    result = { ok: false, error: (err as NodeJS.ErrnoException).code || 'error' };
  }
  // Only a line that was taken: a refusal is the client's to try again.
  if (result.ok) noteSent(userId, msg.idempotencyKey);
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
  // RPE2E (#382) was removed in 2.9.0; an older client that still sends
  // this is told so in the buffer it typed in.
  const networkId = msg.networkId == null ? NaN : Number(msg.networkId);
  if (!Number.isFinite(networkId) || networkId <= 0) return;
  sayE2eRemoved(ws, userId, networkId, typeof msg.target === 'string' ? msg.target : '');
}

export function onFish(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  // FiSH keys (#1607). `target` is the name the key is for; the answer
  // goes to `issuingTarget`, the buffer it was typed in.
  const networkId = msg.networkId == null ? NaN : Number(msg.networkId);
  const name = typeof msg.target === 'string' ? msg.target.trim() : '';
  const issuing = typeof msg.issuingTarget === 'string' ? msg.issuingTarget : name;
  if (!Number.isFinite(networkId) || networkId <= 0) return;
  runFishCommand(ws, userId, networkId, String(msg.action), name, msg.key, issuing);
}

export function onCtcp(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  // /ctcp and /ping (#263). The reply is routed back to `issuingTarget`.
  const networkId = msg.networkId == null ? NaN : Number(msg.networkId);
  const ctcpTarget = typeof msg.target === 'string' ? msg.target.trim() : '';
  const ctcpType = typeof msg.ctcpType === 'string' ? msg.ctcpType.trim() : '';
  const ctcpArgs = typeof msg.args === 'string' ? msg.args : '';
  const issuingTarget = typeof msg.issuingTarget === 'string' ? msg.issuingTarget : '';
  if (!Number.isFinite(networkId) || networkId <= 0 || !ctcpTarget || !ctcpType) return;
  // ircManager refuses a `=nick` DCC chat target, and its bare false would
  // read as "not connected". `/ping` sends a fresh timestamp, so it is
  // suggested only for a PING that had no arguments.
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
    fanOut(userId, { ...withBufferId(userId, decorateMessage(userId, evt)), kind: 'irc' });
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
    // /ping arrives as a PING on this path.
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
    fanOut(userId, { ...withBufferId(userId, decorateMessage(userId, evt)), kind: 'irc' });
  }
}

export function onE2eExport(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  // Removed with RPE2E (2.9.0); answered so an older client is not left waiting.
  send(ws, {
    kind: msg.type === 'e2e-export' ? 'e2eExport' : 'e2eImport',
    ok: false,
    reason: '/e2e was removed in Lurker 2.9.0',
  });
}

export function onRaw(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  // raw() runs a string replace on the line; a non-string throws.
  if (typeof msg.line !== 'string') {
    rejectField(ws, msg, 'line');
    return;
  }
  // A client without the /e2e command sends it as a raw line. Answered
  // here: the network would only say it knows no such command.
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
  // Nothing is written or echoed here: the network's echo comes back as a
  // `reaction` frame. A refusal is silent, since the client never renders a
  // reaction optimistically.
  const messageId = Number(msg.messageId);
  if (!Number.isFinite(messageId) || messageId <= 0) return;
  if (typeof msg.value !== 'string') return;
  ircManager.react(userId, messageId, msg.value, msg.remove === true);
}

export function onRedact(ws: LurkerWebSocket, user: User, msg: WsPayload): void {
  const userId = user.id;
  // The network answers a REDACT (#1013) with its own, fanned out as
  // `message-redacted`, or a FAIL REDACT; nothing is written here.
  const messageId = Number(msg.messageId);
  if (!Number.isFinite(messageId) || messageId <= 0) return;
  const reason = typeof msg.reason === 'string' ? msg.reason.slice(0, 400) : undefined;
  // The user confirmed the delete, so a request that cannot go out is
  // reported in the line's buffer rather than dropped silently.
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
  // A resumed client re-reads reactions on lines it already holds. Every id
  // asked about is answered: an id with no reactions is how a removal made
  // while it was away reaches it.
  if (!Array.isArray(msg.messageIds)) return;
  const ids = (msg.messageIds as unknown[])
    .map(Number)
    .filter((n) => Number.isInteger(n) && n > 0)
    .slice(0, MAX_REACTION_SYNC_IDS);
  if (ids.length === 0) return;
  const found = reactionsForMessages(userId, ids);
  // Lines deleted while the client was away (#1013).
  const deleted = redactionsForMessages(userId, ids);
  send(ws, {
    kind: 'reactions-sync',
    messageIds: ids,
    reactions: Object.fromEntries(found),
    redactions: Object.fromEntries(deleted),
  });
}

// Reply threads were removed in 2.9.0. A tab left open across the upgrade
// may still ask, and gets an empty answer in the shape it knows.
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
  // Removed in protocol version 2 (#799). The error carries the request's
  // `token` so a client waiting on a token-matched reply stops waiting.
  send(ws, {
    kind: 'error',
    text: 'search moved to GET /api/search',
    code: 'search_removed',
    token: msg.token ?? null,
  });
}
