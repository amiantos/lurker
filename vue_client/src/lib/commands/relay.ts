// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Parser for /relay (#277). The pattern is the raw remainder of the line with
// significant spaces, so tokens are peeled by hand instead of tokenizeArgs.
// `-source <label>` (#1620) is read before the nick or straight after it,
// never from inside the pattern.

import { RELAY_SOURCE_MAX, compileRelayTemplate } from '../../../../shared/parseRelay.js';

export type RelayCommand =
  | { kind: 'list' }
  | { kind: 'add'; nick: string; pattern: string; source: string }
  | { kind: 'remove'; nick: string }
  | { kind: 'error'; message: string };

const ADD = new Set(['add', 'mark', 'set']);
const REMOVE = new Set(['remove', 'rm', 'del', 'delete', 'unmark']);

const ADD_USAGE = 'usage: /relay add [-source <label>] <nick> [pattern]';
const USAGE = `usage: /relay [list] · ${ADD_USAGE.slice(7)} · /relay remove <nick>`;

// The remainder keeps its internal spacing.
function peel(s: string): [string, string] {
  const m = /^(\S+)\s*([\s\S]*)$/.exec(s.trimStart());
  return m ? [m[1], m[2]] : ['', ''];
}

function unquote(s: string): string {
  if (
    s.length >= 2 &&
    ((s[0] === '"' && s[s.length - 1] === '"') || (s[0] === "'" && s[s.length - 1] === "'"))
  ) {
    return s.slice(1, -1);
  }
  return s;
}

// null when `s` does not open with `-source` or `--source`; `error` when its
// label is missing or unusable.
type SourceOpt = { source: string; rest: string } | { error: string };

function peelSource(s: string): SourceOpt | null {
  const [flag, after] = peel(s);
  if (!/^--?source$/i.test(flag)) return null;
  const quoted = /^(["'])(.*?)\1\s*([\s\S]*)$/.exec(after);
  const [value, rest] = quoted ? [quoted[2].trim(), quoted[3]] : peel(after);
  // Empty, an unclosed quote, or the pattern's first word in place of a label.
  if (!value || /^["']/.test(value) || /\{(source|nick|message)\}/.test(value)) {
    return { error: `-source needs a label. ${ADD_USAGE}` };
  }
  // UTF-16 units, as the server's cap counts.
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
    // A piece of the pattern in place of the nick, or `--source=WEB`.
    if (!nick || /\{(source|nick|message)\}/.test(nick) || /^--?source/i.test(nick)) {
      return { kind: 'error', message: ADD_USAGE };
    }
    const tail = lead ? null : peelSource(afterNick);
    if (tail && 'error' in tail) return { kind: 'error', message: tail.error };
    const pattern = tail ? tail.rest : afterNick;
    const source = (lead ?? tail)?.source ?? '';
    const template = unquote(pattern.trim());
    // A template the matcher refuses would save and never match.
    if (template.trim() && !compileRelayTemplate(template.trim())) {
      return { kind: 'error', message: 'a pattern needs {nick} and {message}, each used once.' };
    }
    return { kind: 'add', nick, pattern: template, source };
  }

  if (REMOVE.has(verb)) {
    const [nick] = peel(rest);
    if (!nick) return { kind: 'error', message: 'usage: /relay remove <nick>' };
    return { kind: 'remove', nick };
  }

  return { kind: 'error', message: `unknown subcommand "${sub}". ${USAGE}` };
}
