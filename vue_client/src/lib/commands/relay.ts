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

import { RELAY_SOURCE_MAX, compileRelayTemplate } from '../../../../shared/parseRelay.js';

export type RelayCommand =
  | { kind: 'list' }
  | { kind: 'add'; nick: string; pattern: string; source: string }
  | { kind: 'continue'; nick: string; bytes: number }
  | { kind: 'remove'; nick: string }
  | { kind: 'error'; message: string };

const ADD = new Set(['add', 'mark', 'set']);
const REMOVE = new Set(['remove', 'rm', 'del', 'delete', 'unmark']);

const ADD_USAGE = 'usage: /relay add [-source <label>] <nick> [pattern]';
const USAGE = `usage: /relay [list] · ${ADD_USAGE.slice(7)} · /relay continue <nick> [bytes|off] · /relay remove <nick>`;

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
// run. Returns null when `s` doesn't open with the option, and an `error` when
// the option is there without a label it can use.
type SourceOpt = { source: string; rest: string } | { error: string };

function peelSource(s: string): SourceOpt | null {
  const [flag, after] = peel(s);
  if (!/^--?source$/i.test(flag)) return null;
  const quoted = /^(["'])(.*?)\1\s*([\s\S]*)$/.exec(after);
  const [value, rest] = quoted ? [quoted[2].trim(), quoted[3]] : peel(after);
  // Nothing after it, a quote that never closes, or the pattern's first word
  // where a forgotten label should be.
  if (!value || /^["']/.test(value) || /\{(source|nick|message)\}/.test(value)) {
    return { error: `-source needs a label. ${ADD_USAGE}` };
  }
  // Counted as the server's cap cuts it, in UTF-16 units.
  if (value.length > RELAY_SOURCE_MAX) {
    return { error: `a -source label is ${RELAY_SOURCE_MAX} characters at most.` };
  }
  return { source: value, rest };
}

export function parseRelayCommand(argLine: string): RelayCommand {
  const trimmed = (argLine || '').trim();
  if (!trimmed) return { kind: 'list' };

  const [sub, rest] = peel(trimmed);
  const verb = sub.toLowerCase();

  if (verb === 'list' || verb === 'ls') return { kind: 'list' };

  if (ADD.has(verb)) {
    const lead = peelSource(rest);
    if (lead && 'error' in lead) return { kind: 'error', message: lead.error };
    const [nick, afterNick] = peel(lead ? lead.rest : rest);
    // A piece of the pattern where the nick was forgotten, or `--source=WEB`:
    // neither is a bot to mark.
    if (!nick || /\{(source|nick|message)\}/.test(nick) || /^--?source/i.test(nick)) {
      return { kind: 'error', message: ADD_USAGE };
    }
    const tail = lead ? null : peelSource(afterNick);
    if (tail && 'error' in tail) return { kind: 'error', message: tail.error };
    const pattern = tail ? tail.rest : afterNick;
    const source = (lead ?? tail)?.source ?? '';
    const template = unquote(pattern.trim());
    // Say so now: a template the matcher refuses would save and never match.
    if (template.trim() && !compileRelayTemplate(template.trim())) {
      return { kind: 'error', message: 'a pattern needs {nick} and {message}, each used once.' };
    }
    return { kind: 'add', nick, pattern: template, source };
  }

  if (verb === 'continue') {
    const [nick, value] = peel(rest);
    const bytes = value.toLowerCase() === 'off' ? 0 : Number(value || 320);
    if (!nick || !/^(?:off|\d+)?$/i.test(value) || !Number.isSafeInteger(bytes)) {
      return { kind: 'error', message: 'usage: /relay continue <nick> [bytes|off]' };
    }
    return { kind: 'continue', nick, bytes };
  }

  if (REMOVE.has(verb)) {
    const [nick] = peel(rest);
    if (!nick) return { kind: 'error', message: 'usage: /relay remove <nick>' };
    return { kind: 'remove', nick };
  }

  return { kind: 'error', message: `unknown subcommand "${sub}". ${USAGE}` };
}
