// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Mirrors irc-framework's outgoing splitter (client.sendMessage / client.action)
// so we can publish self-message events that match exactly what peers receive
// on the wire — one event per PRIVMSG sent. Without this, the sender's buffer
// shows a single long line while everyone else sees N chunks.
//
// We reuse irc-framework's own lineBreak() rather than reimplementing the
// byte/word/grapheme/codepoint cascade, so the split outcome is guaranteed to
// agree with what client.say()/client.action() actually transmits. The import
// reaches into the package's src/ tree — there's no exports map, so the path
// is stable for now; if a future irc-framework adds one, this will fail loudly
// at import time rather than silently diverging.
//
// The send path splits to the network's real line budget (shared/wireBudget,
// #1043), so `bytes` is the caller's. The defaults are the fixed budgets
// irc-framework split by — what a caller with no connection to measure
// against still gets.
import { lineBreak } from 'irc-framework/src/linebreak.js';
import { LEGACY_ACTION_BUDGET, LEGACY_TEXT_BUDGET } from '../../../shared/wireBudget.js';

export const MESSAGE_MAX_BYTES = LEGACY_TEXT_BUDGET;
const ACTION_MAX_BYTES = LEGACY_ACTION_BUDGET;

function chunk(text: string, bytes: number): string[] {
  const pieces = [
    ...lineBreak(text, {
      bytes,
      allowBreakingWords: true,
      allowBreakingGraphemes: true,
    }),
  ];
  // lineBreak drops a line that is all whitespace. One that fits still goes as
  // written: it's a line someone sent — an attached bouncer client's would
  // otherwise vanish with no echo and no error (#1043 review).
  if (pieces.length === 0 && text && Buffer.byteLength(text) <= bytes) return [text];
  return pieces;
}

// The wire pieces of one logical line inside a draft/multiline batch, where the
// 2nd+ piece is a concat continuation the receiver glues straight onto the one
// before it. lineBreak drops the whitespace it cuts a line at — right for
// independent PRIVMSGs, where the cut reads as a line break anyway, and wrong
// here: "AAA BBB" cut at the space came back as "AAABBB" on every multiline
// client, ours included (the self echo is reassembled from these pieces). Only
// whitespace is ever dropped, and only between pieces, so walking the original
// alongside the pieces finds each dropped run: whatever lies between where one
// piece ends and the next begins. It goes back on the trailing edge of the
// piece before it when that still fits the budget (obby does the same), else
// on the leading edge of the piece after, else as pieces of its own.
function chunkConcat(line: string, bytes: number): string[] {
  const pieces = chunk(line, bytes);
  if (pieces.length <= 1) return pieces;
  const out: string[] = [];
  // Whitespace alone, in budget-sized pieces (a run longer than a whole line is
  // nothing anyone types, but the join must stay byte-exact regardless).
  const pushRuns = (gap: string): void => {
    let run = '';
    for (const ch of gap) {
      if (byteLen(run + ch) > bytes) {
        out.push(run);
        run = '';
      }
      run += ch;
    }
    if (run) out.push(run);
  };
  // `next` with the dropped `gap` before it restored: glued to the piece already
  // out when that fits, else to `next`, else out on its own.
  const attach = (gap: string, next: string): string => {
    const prev = out.length > 0 ? out[out.length - 1] : null;
    if (prev != null && byteLen(prev + gap) <= bytes) {
      out[out.length - 1] = prev + gap;
      return next;
    }
    if (byteLen(gap + next) <= bytes) return gap + next;
    pushRuns(gap);
    return next;
  };
  let cursor = 0;
  for (const piece of pieces) {
    // A piece may itself begin with whitespace (lineBreak keeps an indent that
    // fits), so find it rather than skipping whitespace to it.
    const at = line.indexOf(piece, cursor);
    const gap = at >= 0 ? line.slice(cursor, at) : null;
    // Not this line's pieces in order — lineBreak never does this; keep them as cut.
    if (gap == null || !/^\s*$/.test(gap)) return pieces;
    cursor = at + piece.length;
    out.push(gap ? attach(gap, piece) : piece);
  }
  // Trailing whitespace lineBreak had no room for.
  const tail = line.slice(cursor);
  if (tail) {
    const prev = out[out.length - 1];
    if (byteLen(prev + tail) <= bytes) out[out.length - 1] = prev + tail;
    else pushRuns(tail);
  }
  return out;
}

// Split a PRIVMSG body the way irc-framework would: first on line breaks
// (each becomes its own series of wire messages — \n inside a PRIVMSG is
// illegal anyway), then byte-chunk each line.
export function splitSay(text: string | null | undefined, bytes = MESSAGE_MAX_BYTES): string[] {
  if (text == null || text === '') return [];
  const out: string[] = [];
  for (const line of text.split(/\r\n|\n|\r/)) {
    if (!line) continue;
    out.push(...chunk(line, bytes));
  }
  return out;
}

// CTCP ACTION doesn't pre-split on newlines (matching irc-framework). The
// budget is tighter to leave room for the wrapping \x01ACTION ... \x01.
export function splitAction(text: string | null | undefined, bytes = ACTION_MAX_BYTES): string[] {
  if (text == null || text === '') return [];
  return chunk(text, bytes);
}

// One PRIVMSG inside a `draft/multiline` batch. `concat` true means the line
// re-joins the previous one with NO newline — used when a single logical line
// overflowed the per-message byte budget and had to be split across the wire.
// The receiver reassembles by joining with '\n' except where concat is set.
export interface MultilineWireMessage {
  content: string;
  concat: boolean;
}

// Split a multi-line body into the sequence of PRIVMSGs that make up a
// `draft/multiline` batch. Unlike splitSay, we PRESERVE interior blank lines (an
// empty PRIVMSG with a trailing `:` round-trips as a blank line) so a pasted
// paragraph's breaks survive intact. Leading/trailing blank lines are trimmed,
// though — they'd otherwise send a spurious empty message that the legacy
// splitSay path drops, making the two send paths disagree at newline edges
// (#381 review). Each source line is byte-chunked the same way the wire splitter
// does; the 2nd+ chunk of an over-long line carries concat so the receiver glues
// it back without inserting a newline mid-line, and keeps the whitespace at the
// cut so the glue is seamless (chunkConcat). The whole-batch max-bytes /
// max-lines budget is enforced by partitionMultiline, not here.
export function splitMultiline(
  text: string | null | undefined,
  bytes = MESSAGE_MAX_BYTES,
): MultilineWireMessage[] {
  if (text == null || text === '') return [];
  const out: MultilineWireMessage[] = [];
  for (const line of text.split(/\r\n|\n|\r/)) {
    if (line === '') {
      out.push({ content: '', concat: false });
      continue;
    }
    chunkConcat(line, bytes).forEach((part, i) => {
      out.push({ content: part, concat: i > 0 });
    });
  }
  // Drop blank wire messages at the edges (a concat continuation is never empty,
  // so the !concat guard is belt-and-suspenders).
  while (out.length > 0 && out[0].content === '' && !out[0].concat) out.shift();
  while (out.length > 0 && out[out.length - 1].content === '' && !out[out.length - 1].concat) {
    out.pop();
  }
  return out;
}

function byteLen(s: string): number {
  return Buffer.byteLength(s, 'utf8');
}

export interface MultilineLimits {
  maxBytes: number;
  maxLines: number;
}

// Partition a multi-line body into one-or-more draft/multiline batches, each
// within the server's advertised max-lines (count of wire PRIVMSGs) and
// max-bytes (sum of content bytes). A logical line that had to be byte-split
// into concat continuations is kept whole inside a single batch WHEN IT FITS —
// but a single line bigger than one whole batch is torn across batches at wire
// boundaries rather than packed into one over-budget batch. Overflowing a batch
// would make the server reject it (`FAIL BATCH MULTILINE_MAX_BYTES`) and drop
// the message entirely while we've already echoed it locally — silent data loss
// (#381 review). Returns one WireMessage[] per batch — a body that fits is a
// single batch (one logical message), a larger one becomes N batches instead of
// degrading to N raw lines.
export function partitionMultiline(
  text: string | null | undefined,
  limits: MultilineLimits,
  bytes = MESSAGE_MAX_BYTES,
): MultilineWireMessage[][] {
  const wires = splitMultiline(text, bytes);
  if (wires.length === 0) return [];
  // Re-group wire messages into logical lines (a head plus its concat tail).
  const logical: MultilineWireMessage[][] = [];
  for (const w of wires) {
    if (!w.concat || logical.length === 0) logical.push([w]);
    else logical[logical.length - 1].push(w);
  }
  const batches: MultilineWireMessage[][] = [];
  let cur: MultilineWireMessage[] = [];
  let curBytes = 0;
  const flush = (): void => {
    if (cur.length > 0) {
      batches.push(cur);
      cur = [];
      curBytes = 0;
    }
  };
  for (const line of logical) {
    const lineBytes = line.reduce((n, w) => n + byteLen(w.content), 0);
    // Close the current batch if appending this whole line would overflow it.
    if (
      cur.length > 0 &&
      (cur.length + line.length > limits.maxLines || curBytes + lineBytes > limits.maxBytes)
    ) {
      flush();
    }
    if (line.length <= limits.maxLines && lineBytes <= limits.maxBytes) {
      // Fits in one batch — keep the (possibly concat-split) line whole.
      cur.push(...line);
      curBytes += lineBytes;
    } else {
      // Bigger than a whole batch on its own — tear it across batches at wire
      // boundaries so no single batch exceeds the server's budget. A wire
      // message is at most one line's budget (`bytes`), so it can exceed
      // maxBytes only if the server set max-bytes below a full wire line;
      // re-chunk it smaller in that case so a batch never overflows. (The
      // caller gates max-bytes < 350 to the legacy splitter, but a line's
      // budget can be more than 350.) The re-cut is a concat cut too, so it
      // keeps the whitespace it lands on.
      flush();
      const pieces = line.flatMap((w) =>
        byteLen(w.content) > limits.maxBytes
          ? chunkConcat(w.content, limits.maxBytes).map((c, i) => ({
              content: c,
              concat: i > 0 || w.concat,
            }))
          : [w],
      );
      for (const w of pieces) {
        const wBytes = byteLen(w.content);
        if (
          cur.length > 0 &&
          (cur.length + 1 > limits.maxLines || curBytes + wBytes > limits.maxBytes)
        ) {
          flush();
        }
        cur.push(w);
        curBytes += wBytes;
      }
    }
  }
  flush();
  return batches;
}

// True when `text` carries a newline that isn't just a leading/trailing edge —
// i.e. it would actually become a multi-line draft/multiline send once
// splitMultiline trims edge blanks. The send path batches on this (not a bare
// newline test) so "hello\n" stays a single-line legacy send, and the server
// agrees with the client's multilineMessageCount, which trims the same way. A
// body with no newline still batches when it is too long for one PRIVMSG — that
// test is the chunk count, made by the caller. (#381)
export function hasInteriorNewline(text: string): boolean {
  return /\r\n|\n|\r/.test(text.replace(/^(?:\r\n|\r|\n)+/, '').replace(/(?:\r\n|\r|\n)+$/, ''));
}

// Inverse of the receiver's reassembly: collapse a batch's wire messages back
// into the display text a multiline-capable peer would show (join with '\n'
// except across concat continuations). Used for the sender's local echo so each
// self bubble matches what the channel sees, one per batch. (#381)
export function reassembleMultiline(wires: MultilineWireMessage[]): string {
  let text = '';
  wires.forEach((w, i) => {
    if (i === 0) text = w.content;
    else text += w.concat ? w.content : `\n${w.content}`;
  });
  return text;
}
