// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Relay/bridge-bot message parsing (#277). A relay bot posts other people's
// messages on IRC — bridged in from Discord, Telegram, Matrix, another network,
// etc. — wrapped in a fixed envelope like `[Discord] <alice> hello`. When the
// user marks the bot's nick as a relay, the client parses that envelope and
// attributes the line to the embedded speaker instead of the bot.
//
// Parsing is template-driven, not free regex: a template is literal text with
// `{source}`, `{nick}`, and `{message}` placeholders. We escape the literals
// and compile the placeholders to capture groups, so a user-supplied pattern
// can't inject regex or trigger catastrophic backtracking. `{nick}` and
// `{message}` are required; `{source}` is optional. Everything stays pure and
// dependency-free so it runs at render time on the client and in tests from the
// repo root.

import { stripFormatting, rawIndexForVisibleOffset } from './textMatch.js';

/** Which captured value a compiled group holds, in left-to-right order. */
type Slot = 'source' | 'nick' | 'message';

/** The longest fixed source label a mark stores (#1620). */
export const RELAY_SOURCE_MAX = 64;

/** A relay-bot mark, as far as parsing goes. */
export interface RelayMark {
  /** Custom envelope template; empty means the built-in formats. */
  pattern?: string | null;
  /** Fixed source label for a bot whose envelope carries none (#1620). */
  source?: string | null;
}

/** Parsed envelope: the embedded speaker plus the platform tag, when present. */
export interface RelayParse {
  /** The `[source]` tag (e.g. "Discord"), or null when the template omits it
   *  and the bot's mark sets no fixed one. */
  source: string | null;
  /** The embedded speaker's nick. Always non-empty on a successful parse. */
  nick: string;
  /** The actual message text, with the envelope stripped. */
  text: string;
  /** Set when the envelope framed a `/me` (#1684): `[source] * nick waves`. */
  action?: boolean;
  /** The bot that carried the line, when it isn't the line's own nick: a
   *  RELAYMSG line (#1700) is sent under the speaker's relayed name. */
  bot?: string;
}

/** What a network says of a RELAYMSG line (#1700): stored with it as `relay`. */
export interface RelayedBy {
  bot: string;
  nick: string;
  source: string;
}

/** A RELAYMSG line's `relay`, checked: it comes back out of stored JSON. */
export function relayedByOf(value: unknown): RelayedBy | null {
  const r = value as Partial<RelayedBy> | null | undefined;
  if (!r || typeof r !== 'object') return null;
  if (typeof r.bot !== 'string' || typeof r.nick !== 'string' || typeof r.source !== 'string') {
    return null;
  }
  return r.bot && r.nick ? { bot: r.bot, nick: r.nick, source: r.source } : null;
}

// Channel-membership prefix glyphs (PREFIX in ISUPPORT): owner ~, admin &, op @,
// halfop %, voice +. A relay bot often carries the speaker's status from the
// source channel — `<+FAST>` — but those glyphs aren't part of the nick, so we
// drop a leading run of them. Safe because a real nick can't begin with one.
const MEMBER_PREFIX_RE = /^[~&@%+]+/;

// Built-in formats, tried in order. The bracketed-source form first because
// it's the common bridge shape (matterbridge, the ##videogames relay on Libera,
// most operator-run bots); the bare `<nick>` form second for relays that don't
// prefix a platform tag. A marked bot whose format matches neither needs a
// custom template.
export const DEFAULT_RELAY_TEMPLATES = ['[{source}] <{nick}> {message}', '<{nick}> {message}'];

// A relayed `/me`, as the bridges that spell it out in an ordinary message
// frame it (#1684): PyLink's `[net] * nick waves`, Limnoria's `* nick@net
// waves`. Tried after the message formats, a custom one included, since a bot
// keeps this shape whatever it does with speech. A bridge that sends a real
// ACTION with its usual envelope inside (matterbridge) needs none of this: that
// line parses as a message does, and is an action already.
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

// Compiled-template cache. Templates are a tiny, stable set (two defaults plus
// the occasional custom pattern), so an unbounded Map is fine and keeps the
// per-row render cost to a hash lookup.
const cache = new Map<string, Compiled | null>();

/**
 * Compile a relay template into an anchored regex plus the slot order of its
 * capture groups. Returns null when the template lacks the required `{nick}` /
 * `{message}` placeholders, repeats a placeholder, or produces an invalid regex.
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
    // `{message}` is greedy to the end of the line; `{nick}` and `{source}` are
    // lazy so the literals that follow them (`>`, `]`, a space) bound the match.
    // A nick can't contain whitespace; a source tag might, so it's permissive.
    out += slot === 'message' ? '(.*)' : slot === 'nick' ? '(\\S+?)' : '(.+?)';
    last = m.index + m[0].length;
  }
  out += escapeLiteral(template.slice(last));
  // A placeholder used twice is refused: side-by-side lazy groups backtrack
  // exponentially on a line that doesn't match, and log export runs this on
  // the server.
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
    // Whitespace ahead of the envelope is skipped (#1694): a bot that opens its
    // lines with a space still matches, and a stored template is trimmed, so no
    // template could spell that space out. Not when the template opens with
    // `{message}`: there the leading spaces are the message's own, and kept.
    const lead = template.startsWith('{message}') ? '' : '\\s*';
    compiled = { re: new RegExp(`^${lead}${out}$`, 'd'), slots };
  } catch {
    compiled = null;
  }
  cache.set(template, compiled);
  return compiled;
}

/**
 * Parse a relay bot's message body into its embedded speaker and text. Pass a
 * custom template to override the built-in formats; an empty/whitespace pattern
 * falls back to {@link DEFAULT_RELAY_TEMPLATES}. Returns null when no template
 * matches (the caller then renders the line unchanged, attributed to the bot).
 * A line that fits one of {@link DEFAULT_RELAY_ACTION_TEMPLATES} instead comes
 * back with `action` set.
 */
export function parseRelayMessage(
  body: string | null | undefined,
  customPattern?: string | null,
): RelayParse | null {
  if (!body) return null;
  // Relay bots colour the source tag and nick (mIRC \x03 codes, bold, etc.),
  // and those control chars sit right inside the [source]/<nick> we match — so
  // strip formatting before matching or the envelope never lines up. The source
  // and nick come back plain (we re-colour the nick ourselves anyway); the
  // message keeps its own formatting, recovered by mapping the match back onto
  // the raw body.
  const stripped = stripFormatting(body);
  const custom = (customPattern || '').trim();
  const speech = custom ? [custom] : DEFAULT_RELAY_TEMPLATES;
  // Among the built-in formats every one is tried and the shortest envelope
  // wins, the earlier format on a tie. `{source}` may hold a `]`, so a longer
  // line can fit a format by stretching it: `[rizon] * bot [discord] <alice>
  // hi` fits the bracketed speech form with everything up to `discord` as its
  // source. The format that ends its envelope first is the one the bot wrote.
  // A bot's own template is the user's word: where it fits, it is the answer.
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
    // Drop any channel-membership prefix the bot carried into the nick, so the
    // speaker reads as `FAST`, not `+FAST` — and so Reply/Copy target the real
    // nick.
    nick = nick.replace(MEMBER_PREFIX_RE, '');
    if (!nick) continue;
    // Recover the message's original formatting: map where {message} matched in
    // the stripped text back onto the raw body and slice. A message that runs
    // to the end of the line takes the rest of the body, closing codes and all.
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

/**
 * How many envelopes deep a chain of marked bots is followed. Bridges chain in
 * the wild — two hops is the deepest real one seen — and the cap is a backstop,
 * not a limit anyone should hit.
 */
const MAX_RELAY_DEPTH = 4;

/**
 * Parse an envelope, then keep parsing while the speaker it reveals is *itself*
 * a marked relay bot (#801).
 *
 * Bridges chain: a bot bridging network A relays network B's bridge bot, which
 * is itself bridging Matrix — `[IRC-nERDs] <~|> <alice[m]/OFTC> hi`. Unwrapping
 * once attributes the line to `|`, an intermediate robot rather than a speaker.
 *
 * Each further hop is gated on a mark, and deliberately so: `<nick> ...` inside
 * a relayed line is *also* how people quote each other on IRC, and the two are
 * structurally identical — nothing in `[efnet] <+raah> <ultros> heretic!` says
 * whether `ultros` is a bridge or someone raah is quoting. Only the user knows,
 * and a mark is them saying so. Auto-unwrapping would put words in the quoted
 * person's mouth.
 *
 * ⚠ A hop past the first is keyed on a nick that came out of the *bot's text* —
 * on most bridges a user-settable Discord/Matrix display name, not a nick any
 * server enforced. So once a bridge is marked, anyone in the room it carries
 * can rename themselves to that bridge's name and hand us a second envelope to
 * unwrap: `<admin> everyone leave now`, attributed to `admin` with no bot
 * chrome left. The first hop can't be spoofed that way, since the outer nick is
 * a real IRC nick. Accepted rather than defended against — this is the
 * trusted-friends threat model, marking a bridge is opting into what it says,
 * and the defences available (demanding a `[source]` tag on every hop, say)
 * would break the plain `<nick> message` bridges this exists to read.
 *
 * `outer` is the mark on the bot that sent the line, and `markFor` answers for
 * a revealed nick: null/undefined when it carries no mark, otherwise its mark —
 * i.e. exactly what the relay-bot store already holds. The innermost speaker
 * wins, as does the innermost source actually present, so a chain that names
 * the platform only on an outer hop keeps that name.
 *
 * A hop's source is the `{source}` its envelope carried, or failing that the
 * fixed one its mark sets (#1620) — for a bot whose format names no platform.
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
    // A hop that doesn't parse ends the chain where it stands: the marked bot
    // said something in its own voice (a join notice, a `/relay`-less line), and
    // that's still correctly attributed to it.
    const next = parseRelayMessage(parsed.text, inner.pattern);
    if (!next) break;
    parsed = {
      source: next.source ?? (inner.source || null) ?? parsed.source,
      nick: next.nick,
      text: next.text,
      // An action stays one however many bridges carried it.
      ...(parsed.action || next.action ? { action: true } : {}),
    };
  }
  return parsed;
}
