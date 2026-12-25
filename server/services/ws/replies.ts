// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The answers a refused or acknowledged client frame gets.

import type { DraftWrite } from '../draftsService.js';
import { type LurkerWebSocket, type WsPayload, frameType, send } from './wsHub.js';

// For a field of the wrong type on a path the verb registry does not type.
export function rejectField(ws: LurkerWebSocket, msg: WsPayload, field: string): void {
  send(ws, { kind: 'error', text: `invalid frame: ${frameType(msg)}.${field}` });
  if (msg.clientId) {
    send(ws, { kind: 'send-result', clientId: msg.clientId, ok: false, error: 'invalid-frame' });
  }
}

// Answered only when the write carries a clientId; one sent into a dead
// socket is never answered, and the client resends it after it reconnects.
// A `stale` writer (the stored draft was typed later) is sent the standing
// draft, which the fan-out skipped it for.
export function ackDraft(
  ws: LurkerWebSocket,
  msg: WsPayload,
  networkId?: number,
  target?: string,
  result: DraftWrite = { ok: false, error: 'unknown-buffer' },
): void {
  if (msg.clientId) {
    send(ws, {
      kind: 'send-result',
      clientId: msg.clientId,
      ok: result.ok,
      ...(result.ok ? { data: { rev: result.rev } } : { error: result.error }),
    });
  }
  if (result.ok || result.error !== 'stale') return;
  send(ws, {
    kind: 'draft-updated',
    networkId,
    target,
    bufferId: result.bufferId,
    body: result.current?.body ?? '',
    reply: result.current?.reply ?? null,
    rev: result.rev,
  });
}
