// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Parser for the /relay command (#277) — mark, unmark, and list relay/bridge
// bots on the active network. A marked bot's messages get re-attributed to the
// speaker embedded in their envelope (`[Discord] <alice> hi` → alice).
//
// Pure and dependency-free so it unit-tests outside the Vue SFC, like the other
// command parsers. The custom-pattern argument is the *raw remainder* of the
// line — a template such as `<{nick}> {message}` whose spaces are significant —
// so we peel tokens by hand instead of tokenizeArgs, which would split and
// de-quote it.
//
// `-source <label>` (#1620) gives a bot a fixed source label, for an envelope
// that names no platform. It's read ahead of the nick or straight after it,
// never from inside the pattern, which stays literal.

export type RelayCommand =
  | { kind: 'list' }
  | { kind: 'add'; nick: string; pattern: string; source: string }
  | { kind: 'remove'; nick: string }
  | { kind: 'error'; message: string };

const ADD = new Set(['add', 'mark', 'set']);
const REMOVE = new Set(['remove', 'rm', 'del', 'delete', 'unmark']);

const ADD_USAGE = 'usage: /relay add <nick> [-source <label>] [pattern]';
const USAGE = `usage: /relay [list] · ${ADD_USAGE.slice(7)} · /relay remove <nick>`;

// Split off the first whitespace-delimited token, returning [token, remainder].
// The remainder keeps its internal spacing (only the gap after the token is
// consumed) so a custom template survives intact.
function peel(s: string): [string, string] {
  const m = /^(\S+)\s*([\s\S]*)$/.exec(s.trimStart());
  return m ? [m[1], m[2]] : ['', ''];
}

// Drop one matching pair of surrounding quotes, if present — a convenience so
// `/relay add bot "[{s}] <{n}> {m}"` works even though quoting isn't required.
function unquote(s: string): string {
  if (
    s.length >= 2 &&
    ((s[0] === '"' && s[s.length - 1] === '"') || (s[0] === "'" && s[s.length - 1] === "'"))
  ) {
    return s.slice(1, -1);
  }
  return s;
}

// A leading `-source <label>` (or `--source`), the label one word or a quoted
// run. Returns null when `s` doesn't open with the option, and a null `source`
// when the option is there with nothing after it.
function peelSource(s: string): { source: string | null; rest: string } | null {
  const [flag, after] = peel(s);
  if (!/^--?source$/i.test(flag)) return null;
  const quoted = /^(["'])(.*?)\1\s*([\s\S]*)$/.exec(after);
  const [value, rest] = quoted ? [quoted[2].trim(), quoted[3]] : peel(after);
  return { source: value || null, rest };
}

export function parseRelayCommand(argLine: string): RelayCommand {
  const trimmed = (argLine || '').trim();
  if (!trimmed) return { kind: 'list' };

  const [sub, rest] = peel(trimmed);
  const verb = sub.toLowerCase();

  if (verb === 'list' || verb === 'ls') return { kind: 'list' };

  if (ADD.has(verb)) {
    const lead = peelSource(rest);
    const [nick, afterNick] = peel(lead ? lead.rest : rest);
    const tail = lead ? null : peelSource(afterNick);
    const opt = lead ?? tail;
    if (opt && opt.source === null) {
      return { kind: 'error', message: `-source needs a label. ${ADD_USAGE}` };
    }
    // A nick can't open with `-`, so this is an option we don't have.
    if (!nick || nick.startsWith('-')) return { kind: 'error', message: ADD_USAGE };
    const pattern = tail ? tail.rest : afterNick;
    return { kind: 'add', nick, pattern: unquote(pattern.trim()), source: opt?.source ?? '' };
  }

  if (REMOVE.has(verb)) {
    const [nick] = peel(rest);
    if (!nick) return { kind: 'error', message: 'usage: /relay remove <nick>' };
    return { kind: 'remove', nick };
  }

  return { kind: 'error', message: `unknown subcommand "${sub}". ${USAGE}` };
}
