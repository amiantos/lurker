// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Relay/bridge-bot envelope parsing (#277): attributes `[Discord] <alice> hello`
// to the embedded speaker. Templates are literal text with placeholders, never
// user regex, so a pattern cannot inject regex or backtrack catastrophically.

import { stripFormatting, rawIndexForVisibleOffset } from './textMatch.js';

type Slot = 'source' | 'nick' | 'message';

/** The longest fixed source label a mark stores (#1620). */
export const RELAY_SOURCE_MAX = 64;

export interface RelayMark {
  /** Empty means the built-in formats. */
  pattern?: string | null;
  /** Fixed source label for a bot whose envelope carries none (#1620). */
  source?: string | null;
}

export interface RelayParse {
  /** Null when the template omits `{source}` and the mark sets no fixed one. */
  source: string | null;
  /** Non-empty on a successful parse. */
  nick: string;
  text: string;
  /** Set when the envelope framed a `/me` (#1684): `[source] * nick waves`. */
  action?: boolean;
  /** The carrying bot, when it is not the line's own nick: a RELAYMSG line
   *  (#1700) is sent under the speaker's relayed name. */
  bot?: string;
}

/** A RELAYMSG line's `relay`, as stored (#1700). */
export interface RelayedBy {
  bot: string;
  nick: string;
  source: string;
}

/** Validates a `relay` read back from stored JSON. */
export function relayedByOf(value: unknown): RelayedBy | null {
  const r = value as Partial<RelayedBy> | null | undefined;
  if (!r || typeof r !== 'object') return null;
  if (typeof r.bot !== 'string' || typeof r.nick !== 'string' || typeof r.source !== 'string') {
    return null;
  }
  return r.bot && r.nick ? { bot: r.bot, nick: r.nick, source: r.source } : null;
}

// ISUPPORT PREFIX glyphs a relay bot carries into the nick (`<+FAST>`). A real
// nick cannot begin with one.
const MEMBER_PREFIX_RE = /^[~&@%+]+/;

// The earlier format wins a tie.
export const DEFAULT_RELAY_TEMPLATES = ['[{source}] <{nick}> {message}', '<{nick}> {message}'];

// A relayed `/me` spelled out in an ordinary message (#1684): PyLink's
// `[net] * nick waves`, Limnoria's `* nick@net waves`. Tried after the message
// formats, a custom one included.
export const DEFAULT_RELAY_ACTION_TEMPLATES = [
  '[{source}] * {nick} {message}',
  '* {nick} {message}',
];

const PLACEHOLDER = /\{(source|nick|message)\}/g;

function escapeLiteral(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

interface Compiled {
  re: RegExp;
  slots: Slot[];
}

// Unbounded: templates are two defaults plus the occasional custom pattern.
const cache = new Map<string, Compiled | null>();

/**
 * Returns null when `{nick}` or `{message}` is missing, a placeholder repeats,
 * or the regex is invalid.
 */
export function compileRelayTemplate(template: string): Compiled | null {
  if (cache.has(template)) return cache.get(template) ?? null;
  const slots: Slot[] = [];
  let out = '';
  let last = 0;
  let m: RegExpExecArray | null;
  PLACEHOLDER.lastIndex = 0;
  while ((m = PLACEHOLDER.exec(template))) {
    out += escapeLiteral(template.slice(last, m.index));
    const slot = m[1] as Slot;
    slots.push(slot);
    // `{nick}` and `{source}` are lazy so the literals after them bound the
    // match. A source tag may contain whitespace; a nick cannot.
    out += slot === 'message' ? '(.*)' : slot === 'nick' ? '(\\S+?)' : '(.+?)';
    last = m.index + m[0].length;
  }
  out += escapeLiteral(template.slice(last));
  // A repeated placeholder is refused: side-by-side lazy groups backtrack
  // exponentially on a non-matching line, and log export runs this on the server.
  if (
    !slots.includes('nick') ||
    !slots.includes('message') ||
    new Set(slots).size !== slots.length
  ) {
    cache.set(template, null);
    return null;
  }
  let compiled: Compiled | null;
  try {
    // Leading whitespace is skipped (#1694): stored templates are trimmed, so
    // none can spell it out. With a leading `{message}` the spaces are the
    // message's own.
    const lead = template.startsWith('{message}') ? '' : '\\s*';
    compiled = { re: new RegExp(`^${lead}${out}$`, 'd'), slots };
  } catch {
    compiled = null;
  }
  cache.set(template, compiled);
  return compiled;
}

/**
 * Returns null when no template matches. An empty pattern uses the built-in
 * formats; `action` is set when an action template matched.
 */
export function parseRelayMessage(
  body: string | null | undefined,
  customPattern?: string | null,
): RelayParse | null {
  if (!body) return null;
  // Bots colour the source tag and nick, so matching runs on stripped text; the
  // message's own formatting is recovered from the raw body.
  const stripped = stripFormatting(body);
  const custom = (customPattern || '').trim();
  const speech = custom ? [custom] : DEFAULT_RELAY_TEMPLATES;
  // Among built-in formats the shortest envelope wins, the earlier on a tie:
  // `{source}` may hold a `]`, so `[rizon] * bot [discord] <alice> hi` also fits
  // the bracketed speech form. A custom template wins wherever it fits.
  let best: RelayParse | null = null;
  let bestStart = Infinity;
  for (const template of [...speech, ...DEFAULT_RELAY_ACTION_TEMPLATES]) {
    const compiled = compileRelayTemplate(template);
    if (!compiled) continue;
    const match = compiled.re.exec(stripped);
    if (!match) continue;
    let source: string | null = null;
    let nick = '';
    let text = '';
    let span: [number, number] | undefined;
    compiled.slots.forEach((slot, i) => {
      const value = match[i + 1] ?? '';
      if (slot === 'source') source = value;
      else if (slot === 'nick') nick = value;
      else {
        text = value;
        span = match.indices?.[i + 1];
      }
    });
    nick = nick.replace(MEMBER_PREFIX_RE, '');
    if (!nick) continue;
    // A message that runs to the end of the line takes the rest of the body,
    // closing codes included.
    let displayText = text;
    if (span) {
      const end =
        span[1] === stripped.length ? body.length : rawIndexForVisibleOffset(body, span[1]);
      displayText = body.slice(rawIndexForVisibleOffset(body, span[0]), end);
    }
    const parsed: RelayParse = { source, nick, text: displayText };
    if (template === custom) return parsed;
    const start = span?.[0] ?? Infinity;
    if (best && start >= bestStart) continue;
    if (!speech.includes(template)) parsed.action = true;
    best = parsed;
    bestStart = start;
  }
  return best;
}

/** Backstop; two hops is the deepest chain seen in the wild. */
const MAX_RELAY_DEPTH = 4;

/**
 * Keeps parsing while the revealed speaker is itself a marked relay bot (#801).
 * Each hop needs a mark because `<nick> ...` inside a relayed line is also how
 * people quote each other. An inner nick comes from bot text and can be spoofed
 * by anyone the bridge carries; accepted under the trusted-friends threat model.
 * The innermost speaker and the innermost source present win; a hop without
 * `{source}` uses its mark's fixed one (#1620).
 */
export function parseRelayChain(
  body: string | null | undefined,
  outer: RelayMark,
  markFor: (nick: string) => RelayMark | null | undefined,
): RelayParse | null {
  const first = parseRelayMessage(body, outer.pattern);
  if (!first) return null;
  let parsed: RelayParse = { ...first, source: first.source ?? (outer.source || null) };
  for (let depth = 1; depth < MAX_RELAY_DEPTH; depth++) {
    const inner = markFor(parsed.nick);
    if (inner == null) break;
    // A hop that does not parse ends the chain: the marked bot spoke in its own
    // voice, and the line stays attributed to it.
    const next = parseRelayMessage(parsed.text, inner.pattern);
    if (!next) break;
    parsed = {
      source: next.source ?? (inner.source || null) ?? parsed.source,
      nick: next.nick,
      text: next.text,
      ...(parsed.action || next.action ? { action: true } : {}),
    };
  }
  return parsed;
}
