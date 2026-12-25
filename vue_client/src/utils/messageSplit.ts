// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Client-side estimate of how many IRC lines the server will split a message into. A
// simpler port of the server helper, which imports irc-framework's source tree; input with
// no whitespace may miscount by one. Without `userhostBytes` the legacy budgets apply (#1043).
import {
  LEGACY_ACTION_BUDGET,
  LEGACY_TEXT_BUDGET,
  textBudget,
} from '../../../shared/wireBudget.js';

export const MESSAGE_MAX_BYTES = LEGACY_TEXT_BUDGET;
export const ACTION_MAX_BYTES = LEGACY_ACTION_BUDGET;

/** Bytes of text one line to `target` carries, as the server will split it. */
export function textBudgetFor(
  net: { nick?: string; userhostBytes?: number | null } | null | undefined,
  target: string,
  action = false,
): number {
  if (!net?.nick || typeof net.userhostBytes !== 'number') {
    return action ? ACTION_MAX_BYTES : MESSAGE_MAX_BYTES;
  }
  return textBudget({
    nick: net.nick,
    userhostBytes: net.userhostBytes,
    command: 'PRIVMSG',
    target,
    action,
  });
}

const encoder = new TextEncoder();
// UTF-8 length, the unit of every wire budget.
export function byteLen(s: string): number {
  return encoder.encode(s).byteLength;
}

// Greedy word-pack. A token over the budget is counted in budget-sized slices, an
// approximation of irc-framework's grapheme/codepoint cascade.
function chunksForLine(line: string, bytes: number): number {
  if (!line) return 0;
  if (byteLen(line) <= bytes) return 1;

  let count = 0;
  let cur = '';
  let pendingWs = '';
  const tokens = line.split(/(\s+)/); // alternates non-ws, ws, non-ws, ws...

  const flushNew = (word: string): void => {
    if (cur) {
      count += 1;
      cur = '';
      pendingWs = '';
    }
    if (byteLen(word) <= bytes) {
      cur = word;
      return;
    }
    // By code point, so surrogate pairs are not torn.
    let acc = '';
    for (const cp of word) {
      if (byteLen(acc) + byteLen(cp) > bytes) {
        count += 1;
        acc = cp;
      } else {
        acc += cp;
      }
    }
    cur = acc;
  };

  for (const tok of tokens) {
    if (!tok) continue;
    if (/^\s+$/.test(tok)) {
      pendingWs = tok;
      continue;
    }
    if (!cur) {
      flushNew(tok);
      continue;
    }
    if (byteLen(cur) + byteLen(pendingWs) + byteLen(tok) <= bytes) {
      cur += pendingWs + tok;
      pendingWs = '';
    } else {
      flushNew(tok);
    }
  }
  if (cur) count += 1;
  return count;
}

// Splits on newlines first, as irc-framework's sendMessage() does.
export function chunkCountForSay(
  text: string | null | undefined,
  bytes = MESSAGE_MAX_BYTES,
): number {
  if (!text) return 0;
  let total = 0;
  for (const line of text.split(/\r\n|\n|\r/)) {
    if (!line) continue;
    total += chunksForLine(line, bytes);
  }
  return total;
}

// Non-empty typed lines. Equal to the chunk count when word wrap tore nothing (#1119).
export function lineCountForSay(text: string | null | undefined): number {
  if (!text) return 0;
  return text.split(/\r\n|\n|\r/).filter(Boolean).length;
}

// No newline pre-split, as in irc-framework. The tighter budget leaves room for the
// \x01ACTION ... \x01 wrapper.
export function chunkCountForAction(
  text: string | null | undefined,
  bytes = ACTION_MAX_BYTES,
): number {
  if (!text) return 0;
  return chunksForLine(text, bytes);
}

// 'send' goes out, 'confirm' shows the send-again toast, 'upload' offers the upload-as-.txt
// modal. chat.allow_split_messages bypasses the gate at every size (#578).
// Two lines the user typed (`typedLines` equal to `count`) are a visible split and send
// unasked (#1119). A multiline batch boundary is invisible, so that path passes 0.
export type SplitGate = 'send' | 'confirm' | 'upload';

export function splitGateFor(opts: {
  count: number;
  allowSplit: boolean;
  confirmed: boolean;
  typedLines?: number;
}): SplitGate {
  const { count, allowSplit, confirmed, typedLines = 0 } = opts;
  if (count <= 1 || allowSplit || confirmed) return 'send';
  if (count === 2 && typedLines === count) return 'send';
  return count >= 3 ? 'upload' : 'confirm';
}

export interface MultilineLimits {
  maxBytes: number;
  maxLines: number;
}

// Number of draft/multiline batches, i.e. logical messages the channel sees. 0 means the
// send is not multiline (one line that fits a PRIVMSG, or no cap): callers fall back to the
// wire-chunk estimate. Mirrors the server's partitionMultiline, including the edge-blank trim.
export function multilineMessageCount(
  text: string | null | undefined,
  limits: MultilineLimits | null | undefined,
  bytes = MESSAGE_MAX_BYTES,
): number {
  if (!text || !limits) return 0;
  // Matches the server, which reports null limits for a max-bytes below one wire line.
  if (limits.maxBytes < MESSAGE_MAX_BYTES) return 0;
  const body = text.replace(/^(?:\r\n|\r|\n)+/, '').replace(/(?:\r\n|\r|\n)+$/, '');
  const oneLine = !/\r\n|\n|\r/.test(body);
  let batches = 0;
  let curLines = 0;
  let curBytes = 0;
  const flush = (): void => {
    if (curLines > 0) {
      batches += 1;
      curLines = 0;
      curBytes = 0;
    }
  };
  for (const line of body.split(/\r\n|\n|\r/)) {
    const wireLines = Math.max(1, chunksForLine(line, bytes));
    if (oneLine && wireLines <= 1) return 0;
    const lineBytes = byteLen(line);
    if (
      curLines > 0 &&
      (curLines + wireLines > limits.maxLines || curBytes + lineBytes > limits.maxBytes)
    ) {
      flush();
    }
    if (wireLines > limits.maxLines || lineBytes > limits.maxBytes) {
      flush();
      batches += Math.max(
        Math.ceil(wireLines / limits.maxLines),
        Math.ceil(lineBytes / limits.maxBytes),
      );
      continue;
    }
    curLines += wireLines;
    curBytes += lineBytes;
  }
  flush();
  return batches;
}
