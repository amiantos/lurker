// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The ignore-level vocabulary shared by the server matcher, the client matcher
// and the /ignore parser (#301).

// ALL and the NO* modifier levels are handled by the matcher, not listed here.
// `ctcp-request` is not a stored event: the server checks it before answering a
// sender on its own (CTCP reply, FiSH key exchange) (#430). CTCPS does not
// cover `ctcp`, the type of Lurker's own CTCP status lines.
export const LEVEL_DEFS: Record<string, { types: string[]; dm?: boolean }> = {
  PUBLIC: { types: ['message'], dm: false },
  MSGS: { types: ['message'], dm: true },
  NOTICES: { types: ['notice'] },
  ACTIONS: { types: ['action'] },
  JOINS: { types: ['join'] },
  PARTS: { types: ['part'] },
  // A client without the chghost cap sees a host change as a quit and rejoin (#591).
  QUITS: { types: ['quit', 'chghost'] },
  NICKS: { types: ['nick'] },
  KICKS: { types: ['kick'] },
  MODES: { types: ['mode'] },
  TOPICS: { types: ['topic'] },
  CTCPS: { types: ['ctcp-request'] },
};

// Everything with a sender. System and self rows (motd, error, usermode, own
// nick, names) are excluded.
export const ALL_TYPES = new Set([
  'message',
  'action',
  'notice',
  'join',
  'part',
  'quit',
  'nick',
  'kick',
  'mode',
  'topic',
  'chghost',
  'ctcp-request',
]);

export const HIGHLIGHTABLE = new Set(['message', 'action']);

// Accepts irssi's singular and plural forms.
export const LEVEL_ALIASES: Record<string, string> = {
  PUBLIC: 'PUBLIC',
  PUBLICS: 'PUBLIC',
  MSG: 'MSGS',
  MSGS: 'MSGS',
  NOTICE: 'NOTICES',
  NOTICES: 'NOTICES',
  ACTION: 'ACTIONS',
  ACTIONS: 'ACTIONS',
  JOIN: 'JOINS',
  JOINS: 'JOINS',
  PART: 'PARTS',
  PARTS: 'PARTS',
  QUIT: 'QUITS',
  QUITS: 'QUITS',
  NICK: 'NICKS',
  NICKS: 'NICKS',
  KICK: 'KICKS',
  KICKS: 'KICKS',
  MODE: 'MODES',
  MODES: 'MODES',
  TOPIC: 'TOPICS',
  TOPICS: 'TOPICS',
  CTCP: 'CTCPS',
  CTCPS: 'CTCPS',
  ALL: 'ALL',
  // NOHILIGHT and NOHILITE are irssi's spellings.
  NOHIGHLIGHT: 'NOHIGHLIGHT',
  NOHIGHLIGHTS: 'NOHIGHLIGHT',
  NOHILIGHT: 'NOHIGHLIGHT',
  NOHILITE: 'NOHIGHLIGHT',
  // NOUNREAD suppresses the unread signal (irssi's NO_ACT). NONOTIFY suppresses
  // toast, push and sound. Both leave the message visible (#359).
  NOUNREAD: 'NOUNREAD',
  NOUNREADS: 'NOUNREAD',
  NO_ACT: 'NOUNREAD',
  NOACT: 'NOUNREAD',
  NOACTIVITY: 'NOUNREAD',
  NONOTIFY: 'NONOTIFY',
  NONOTIFYS: 'NONOTIFY',
  NONOTIFICATION: 'NONOTIFY',
  NONOTIFICATIONS: 'NONOTIFY',
};

// The DB dedupe compares the stored levels CSV as a string, so order must be stable.
export const CANONICAL_ORDER = [
  'ALL',
  'PUBLIC',
  'MSGS',
  'NOTICES',
  'ACTIONS',
  'JOINS',
  'PARTS',
  'QUITS',
  'NICKS',
  'KICKS',
  'MODES',
  'TOPICS',
  'CTCPS',
  'NOHIGHLIGHT',
  'NOUNREAD',
  'NONOTIFY',
];

export const KNOWN_LEVELS = new Set(Object.keys(LEVEL_ALIASES));

export function canonicalLevel(token: string): string | null {
  return LEVEL_ALIASES[token.toUpperCase()] ?? null;
}

export function canonicalizeLevels(levels: string[]): string[] {
  const set = new Set<string>();
  for (const l of levels) {
    const c = canonicalLevel(l);
    if (c) set.add(c);
  }
  return CANONICAL_ORDER.filter((l) => set.has(l));
}
