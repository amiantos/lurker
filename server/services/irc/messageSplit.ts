// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Mirrors irc-framework's outgoing splitter, using its own lineBreak(), so
// self-message events match what peers receive: one event per PRIVMSG sent.
// The import reaches into src/, which resolves only while the package has no
// exports map; adding one fails the import loudly.
//
// `bytes` is the network's real line budget (shared/wireBudget, #1043); the
// defaults are irc-framework's fixed budgets.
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
  // lineBreak drops an all-whitespace line. One that fits is sent as written,
  // or a bouncer client's line would vanish with no echo and no error (#1043).
  if (pieces.length === 0 && text && Buffer.byteLength(text) <= bytes) return [text];
  return pieces;
}

// The wire pieces of one logical line in a draft/multiline batch; each later
// piece is a concat continuation. lineBreak drops the whitespace it cuts at
// ("AAA BBB" would rejoin as "AAABBB"), so each dropped run is restored: on the
// piece before when that fits (as obby does), else the piece after, else alone.
function chunkConcat(line: string, bytes: number): string[] {
  const pieces = chunk(line, bytes);
  if (pieces.length <= 1) return pieces;
  const out: string[] = [];
  // Whitespace alone, in budget-sized pieces, so the join stays byte-exact.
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
    // A piece may begin with whitespace (lineBreak keeps an indent that fits),
    // so it is located by search.
    const at = line.indexOf(piece, cursor);
    const gap = at >= 0 ? line.slice(cursor, at) : null;
    // Defensive: lineBreak never returns pieces out of order.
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

// Splits on line breaks first, as irc-framework does, then byte-chunks each line.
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
// budget leaves room for the wrapping \x01ACTION ... \x01.
export function splitAction(text: string | null | undefined, bytes = ACTION_MAX_BYTES): string[] {
  if (text == null || text === '') return [];
  return chunk(text, bytes);
}

// One PRIVMSG inside a `draft/multiline` batch. `concat` joins it to the
// previous message with no newline.
export interface MultilineWireMessage {
  content: string;
  concat: boolean;
}

// The PRIVMSGs of a `draft/multiline` batch. Interior blank lines are kept (an
// empty PRIVMSG round-trips as a blank line); leading and trailing ones are
// trimmed so this agrees with splitSay at newline edges (#381). The batch's
// max-bytes / max-lines budget is enforced by partitionMultiline.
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

// Partitions a body into draft/multiline batches within the server's max-lines
// (wire PRIVMSGs) and max-bytes (content bytes). A logical line stays in one
// batch when it fits, else it is torn across batches at wire boundaries. An
// over-budget batch is rejected (`FAIL BATCH MULTILINE_MAX_BYTES`) after the
// local echo, silently losing the message (#381).
export function partitionMultiline(
  text: string | null | undefined,
  limits: MultilineLimits,
  bytes = MESSAGE_MAX_BYTES,
): MultilineWireMessage[][] {
  const wires = splitMultiline(text, bytes);
  if (wires.length === 0) return [];
  // A logical line is a head plus its concat tail.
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
    if (
      cur.length > 0 &&
      (cur.length + line.length > limits.maxLines || curBytes + lineBytes > limits.maxBytes)
    ) {
      flush();
    }
    if (line.length <= limits.maxLines && lineBytes <= limits.maxBytes) {
      cur.push(...line);
      curBytes += lineBytes;
    } else {
      // A wire message exceeds maxBytes only when the server's max-bytes is
      // below a full wire line; it is re-chunked smaller. The caller gates
      // max-bytes < 350 to the legacy splitter, but a line's budget can be more.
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

// True when `text` has a newline that survives splitMultiline's edge trim, so
// "hello\n" stays a single-line legacy send. Matches the client's
// multilineMessageCount, which trims the same way. (#381)
export function hasInteriorNewline(text: string): boolean {
  return /\r\n|\n|\r/.test(text.replace(/^(?:\r\n|\r|\n)+/, '').replace(/(?:\r\n|\r|\n)+$/, ''));
}

// The display text a multiline-capable peer would show for a batch; used for
// the sender's local echo. (#381)
export function reassembleMultiline(wires: MultilineWireMessage[]): string {
  let text = '';
  wires.forEach((w, i) => {
    if (i === 0) text = w.content;
    else text += w.concat ? w.content : `\n${w.content}`;
  });
  return text;
}
