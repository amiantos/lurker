// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Command aliases (#276): `/alias greet /me waves at $1`, then `/greet bob`.
// The grammar is irssi's and WeeChat's where they agree, WeeChat's where they don't.

export const ALIAS_NAME_MAX = 64;
export const ALIAS_BODY_MAX = 4096;

/** Bounds a chain of different aliases; an alias never re-enters itself. */
export const MAX_ALIAS_DEPTH = 10;

/**
 * Depth alone doesn't bound fan-out: six aliases that each run the next twenty
 * times are 3.2 million commands. Past this, nothing is run.
 */
export const MAX_ALIAS_COMMANDS = 500;

/** Reserved so an alias that replaces a command can always be listed and removed. */
export const RESERVED_ALIAS_NAMES: readonly string[] = ['alias', 'unalias'];

export interface Alias {
  readonly name: string;
  readonly body: string;
}

export type AliasNameResult =
  | { readonly ok: true; readonly name: string }
  | { readonly ok: false; readonly error: string };

/**
 * Lookup form, without normalizeAliasName's rules, so a stored row that breaks
 * one (an import, a name reserved since) can still be edited or removed.
 */
export function aliasKey(raw: string): string {
  return raw.trim().replace(/^\/+/, '').toLowerCase();
}

export function normalizeAliasName(raw: string): AliasNameResult {
  const name = aliasKey(raw);
  if (!name) return { ok: false, error: 'an alias needs a name' };
  if (/[\s/]/.test(name))
    return { ok: false, error: "an alias name can't hold a space or a slash" };
  if (name.startsWith('-')) return { ok: false, error: "an alias name can't start with -" };
  // A path segment of dots is resolved away before it reaches /api/aliases/:name.
  if (/^\.+$/.test(name)) return { ok: false, error: "an alias name can't be only dots" };
  if (name.length > ALIAS_NAME_MAX) {
    return { ok: false, error: `an alias name is at most ${ALIAS_NAME_MAX} characters` };
  }
  if (RESERVED_ALIAS_NAMES.includes(name)) {
    return { ok: false, error: `/${name} can't be replaced` };
  }
  return { ok: true, name };
}

export type AliasBodyResult =
  | { readonly ok: true; readonly body: string }
  | { readonly ok: false; readonly error: string };

export function normalizeAliasBody(raw: string): AliasBodyResult {
  const body = raw.trim();
  if (!splitAliasBody(body).length) return { ok: false, error: 'an alias needs a command to run' };
  if (body.length > ALIAS_BODY_MAX) {
    return { ok: false, error: `an alias is at most ${ALIAS_BODY_MAX} characters` };
  }
  return { ok: true, body };
}

/** `\;` is a literal semicolon. */
export function splitAliasBody(body: string): string[] {
  const commands: string[] = [];
  let current = '';
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === '\\' && body[i + 1] === ';') {
      current += ';';
      i++;
    } else if (ch === ';') {
      commands.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  commands.push(current);
  return commands.map((c) => c.trim()).filter(Boolean);
}

export interface AliasContext {
  /** A channel, or the nick of a DM. Empty in the system buffer. */
  readonly channel: string;
  readonly nick: string;
  readonly network: string;
}

const NAMED: readonly (readonly [string, keyof AliasContext])[] = [
  // Longest first, so `$channel` isn't read as `$chan` plus three letters.
  ['channel', 'channel'],
  ['network', 'network'],
  ['chan', 'channel'],
  ['nick', 'nick'],
  ['me', 'nick'],
];

const isDigit = (ch: string | undefined): ch is string =>
  ch !== undefined && ch >= '1' && ch <= '9';
const isWordChar = (ch: string | undefined): boolean => ch !== undefined && /[A-Za-z0-9_]/.test(ch);

function substitute(
  template: string,
  argLine: string,
  words: readonly string[],
  ctx: AliasContext,
): { text: string; usedArgs: boolean } {
  let text = '';
  let usedArgs = false;
  for (let i = 0; i < template.length; i++) {
    const ch = template[i];
    const next = template[i + 1];
    if (ch !== '$') {
      text += ch;
      continue;
    }
    if (next === '$') {
      text += '$';
      i++;
      continue;
    }
    if (next === '*') {
      text += argLine;
      usedArgs = true;
      i++;
      continue;
    }
    if (isDigit(next)) {
      const from = Number(next);
      i++;
      // `$1-bot` and `$1-$2` are a word and a dash; `$1-` anywhere else is a range.
      const after = template[i + 2];
      if (template[i + 1] === '-' && !(after === '$' || /[A-Za-z0_]/.test(after ?? ''))) {
        i++;
        const to = isDigit(template[i + 1]) ? Number(template[++i]) : words.length;
        text += words.slice(from - 1, to).join(' ');
      } else {
        text += words[from - 1] ?? '';
      }
      usedArgs = true;
      continue;
    }
    const named = NAMED.find(
      ([word]) => template.startsWith(word, i + 1) && !isWordChar(template[i + 1 + word.length]),
    );
    if (named) {
      text += ctx[named[1]];
      i += named[0].length;
      continue;
    }
    text += '$';
  }
  return { text, usedArgs };
}

/** Expanded once: a typed word that holds a `$1` or a `;` stays text. */
export function expandAlias(body: string, argLine: string, ctx: AliasContext): string[] {
  const args = argLine.trim();
  const words = args ? args.split(/\s+/) : [];
  let usedArgs = false;
  const lines = splitAliasBody(body).map((template) => {
    const out = substitute(template, args, words, ctx);
    usedArgs ||= out.usedArgs;
    return out.text.trim();
  });
  if (!usedArgs && args && lines.length) {
    lines[lines.length - 1] = `${lines[lines.length - 1]} ${args}`;
  }
  return lines.filter(Boolean).map((line) => (line.startsWith('/') ? line : `/${line}`));
}

export interface ResolvedAliases {
  /** Fully expanded; not to be expanded again. */
  readonly lines: string[];
  /** The alias that was not expanded because the chain was already too deep. */
  readonly stoppedAt: string | null;
  /** More than MAX_ALIAS_COMMANDS commands; `lines` is empty. */
  readonly tooMany: boolean;
}

/**
 * A name already running in the chain is not expanded again, so an alias's own
 * name in its body is the command it replaced (`/alias quit /quit gone fishing`).
 */
export function resolveAliases(
  line: string,
  aliases: readonly Alias[],
  ctx: AliasContext,
): ResolvedAliases {
  const lines: string[] = [];
  const state = { stoppedAt: null as string | null, tooMany: false };
  collect(line, aliases, ctx, [], lines, state);
  return state.tooMany ? { lines: [], ...state } : { lines, ...state };
}

function collect(
  line: string,
  aliases: readonly Alias[],
  ctx: AliasContext,
  running: readonly string[],
  lines: string[],
  state: { stoppedAt: string | null; tooMany: boolean },
): void {
  if (state.tooMany) return;
  const space = line.search(/\s/);
  const verb = aliasKey(space === -1 ? line : line.slice(0, space));
  const alias = aliases.find((a) => a.name === verb);
  // A reserved name is never run as an alias, however it got into the list.
  if (!alias || running.includes(verb) || RESERVED_ALIAS_NAMES.includes(verb)) {
    if (lines.length >= MAX_ALIAS_COMMANDS) state.tooMany = true;
    else lines.push(line);
    return;
  }
  if (running.length >= MAX_ALIAS_DEPTH) {
    state.stoppedAt ??= verb;
    return;
  }
  const args = space === -1 ? '' : line.slice(space);
  for (const expanded of expandAlias(alias.body, args, ctx)) {
    collect(expanded, aliases, ctx, [...running, verb], lines, state);
  }
}

/** The command a plain-rename alias stands in for, for completing its arguments. */
export function aliasTarget(body: string): { verb: string; words: string[] } | null {
  const commands = splitAliasBody(body);
  if (commands.length !== 1 || commands[0].includes('$')) return null;
  const [verb, ...words] = commands[0].replace(/^\//, '').split(/\s+/);
  return verb ? { verb: verb.toLowerCase(), words } : null;
}
