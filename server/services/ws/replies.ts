// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The answers a refused or acknowledged client frame gets.

import type { DraftWrite } from '../draftsService.js';
import { type LurkerWebSocket, type WsPayload, frameType, send } from '../wsHub.js';

// A frame whose field is not the type the handler needs, on a path the verb
// registry does not type. Answered like every other rejection here — an
// error frame, and a send-result for a tab waiting on this clientId — so a
// client bug is visible rather than a silent no-op.
export function rejectField(ws: LurkerWebSocket, msg: WsPayload, field: string): void {
  send(ws, { kind: 'error', text: `invalid frame: ${frameType(msg)}.${field}` });
  if (msg.clientId) {
    send(ws, { kind: 'send-result', clientId: msg.clientId, ok: false, error: 'invalid-frame' });
  }
}

// A draft write is answered when it carries a clientId, so the client knows
// the server has it: one sent into a socket that was already dead is never
// answered, and the client sends it again after it reconnects.
// A refusal is `unknown-buffer` (it named no buffer of theirs, nothing was
// stored) or `stale` (the draft here was typed later). A stale writer is
// then sent the draft that stands, which the fan-out skipped it for.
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
