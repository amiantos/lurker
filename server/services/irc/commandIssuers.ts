// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Tracks which buffer a command was typed in, so an error it draws is shown there (#816).
// An error spends the newest line it fits: older ones are mostly commands that worked.
// Lines with no buffer are tracked too, so their errors land in no other line's buffer.

// More than a connect burst sends in the window.
const MAX_SENT = 128;

// Errors that name the command they refuse where a reply names its target.
const NAMES_COMMAND = new Set(['263', '400', '421', '461']);

// Error numerics outside 4xx and 5xx: RPL_TRYAGAIN, ERR_INVALIDMODEPARAM,
// ERR_TARGCHANGE, the KNOCK refusals, ERR_NOPRIVS, ERR_MLOCKRESTRICTED,
// ERR_INVALIDBAN, ERR_CANNOTDOCOMMAND.
const OTHER_ERRORS = new Set([
  '263',
  '696',
  '707',
  '712',
  '713',
  '714',
  '715',
  '723',
  '742',
  '743',
  '972',
]);

// Keepalives draw no error, and there is one every few seconds.
const NOT_NOTED = new Set(['PING', 'PONG']);

export function isErrorNumeric(command: string): boolean {
  return /^[45]\d\d$/.test(command) || OTHER_ERRORS.has(command);
}

/** Upper-cased; null when the numeric names no command. */
export function refusedCommand(command: string, params: string[]): string | null {
  if (!NAMES_COMMAND.has(command)) return null;
  const named = (params[1] ?? '').toUpperCase();
  // A word, and not the sentence a server sends when it names no command.
  return /^[A-Z0-9]+$/.test(named) ? named : null;
}

// The first middle parameter. The last parameter is the sentence.
function namedTarget(params: string[]): string | null {
  if (params.length < 3) return null;
  const named = params[1] ?? '';
  return named && !named.includes(' ') ? named.toLowerCase() : null;
}

// The command and the words before the trailing parameter, lower-cased, with each
// comma list also split (`JOIN #a,#b`).
function wordsOf(line: string): { verb: string; words: Set<string> } | null {
  const parts = line.trim().split(/ +/);
  while (parts.length && (parts[0].startsWith('@') || parts[0].startsWith(':'))) parts.shift();
  const verb = (parts.shift() ?? '').toUpperCase();
  if (!verb) return null;
  const words = new Set<string>();
  for (const part of parts) {
    if (part.startsWith(':')) break;
    for (const word of [part, ...part.split(',')]) if (word) words.add(word.toLowerCase());
  }
  return { verb, words };
}

interface Sent {
  verb: string;
  words: Set<string>;
  /** Null when the line was not typed in a buffer. */
  issuingTarget: string | null;
  at: number;
}

export class CommandIssuers {
  private lines: Sent[] = [];

  /** `windowMs`: how long after a line went out an error can still answer it. */
  constructor(private readonly windowMs: number) {}

  /** Call for every line put on the wire, in order. */
  sent(line: string, now = Date.now()): void {
    const parsed = wordsOf(line);
    if (!parsed || NOT_NOTED.has(parsed.verb)) return;
    this.prune(now);
    if (this.lines.length >= MAX_SENT) this.lines.shift();
    this.lines.push({ ...parsed, issuingTarget: null, at: now });
  }

  /** Call right after sent() for a line the user typed in `issuingTarget`. */
  typedIn(line: string, issuingTarget: string): void {
    const last = this.lines[this.lines.length - 1];
    if (last && last.verb === wordsOf(line)?.verb) last.issuingTarget = issuingTarget;
  }

  /** Spends the line. Null when no line answers the error, or the one that does has no buffer. */
  take(command: string, params: string[], now = Date.now()): string | null {
    this.prune(now);
    const verb = refusedCommand(command, params);
    const target = verb ? null : namedTarget(params);
    for (let i = this.lines.length - 1; i >= 0; i--) {
      const entry = this.lines[i];
      if (verb && entry.verb !== verb) continue;
      if (target && !entry.words.has(target)) continue;
      this.lines.splice(i, 1);
      return entry.issuingTarget;
    }
    return null;
  }

  clear(): void {
    this.lines = [];
  }

  private prune(now: number): void {
    const from = this.lines.findIndex((entry) => now - entry.at <= this.windowMs);
    this.lines = from === -1 ? [] : this.lines.slice(from);
  }
}
