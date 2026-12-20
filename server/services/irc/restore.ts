// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Replies to the state requests a restore makes for each channel (MODE → 324
// (+329), TOPIC → 331 or 332 (+333)). A real join is volunteered these; a
// synthesised one has to ask, and the server-buffer renderer would print each
// answer as a line of history on every app restart. Kept quiet per channel for a
// short window after the restore — see RESTORE_QUIET_MS.
export const RESTORE_QUIET_NUMERICS = new Set(['221', '324', '329', '331', '332', '333']);
// LURKER_RESTORE_QUIET_MS overrides it, read per restore, so a test can show
// what the restore's own replies do without it.
export const RESTORE_QUIET_MS = 10_000;
// The per-channel state requests after a restore go out one channel at a time,
// and the next channel waits for this one's replies (drainRestoreQueue). This
// deadline is the fallback for a reply that never comes — a server that skips
// a numeric, or a channel the engine still counts us in and the server does
// not — so one silent channel costs one wait, not the whole restore.
// LURKER_RESTORE_STEP_DEADLINE_MS overrides it, read per step, so a test of the
// fallback does not have to sit through it.
export const RESTORE_STEP_DEADLINE_MS = 10_000;
// How long a step may hold its restoreGate slot while its requests wait their
// turn in the queue (#1149). The deadline above counts from the last request
// going; behind a long paste that is later than now, and the slot, shared by
// every connection in the process, must come back regardless. Past this the
// slot is given back — but the walk waits for the requests to go before it
// asks the next channel. ⚠ Not "moves on": its lines are unpaced (rawQuiet),
// so a walk that queued channel after channel behind one paste would send
// them all in one burst the moment the paste cleared, with no reply between
// them to pace it — past solanum's 20-line receive queue at seven channels.
export const RESTORE_STEP_SLOT_CAP_MS = 60_000;
// The terminal reply of each request a restore step makes. Indexed by an
// arbitrary numeric, so the value is `| undefined` — that is what makes the
// `if (!reply) return` guard in noteRestoreReply type-honest for the numerics
// that are not in the map (e.g. the 329 that follows 324).
export type RestoreReply = 'names' | 'topic' | 'mode';
export const RESTORE_REPLY_OF: Record<string, RestoreReply | undefined> = {
  '366': 'names', // RPL_ENDOFNAMES
  '331': 'topic', // RPL_NOTOPIC
  '332': 'topic', // RPL_TOPIC
  '324': 'mode', // RPL_CHANNELMODEIS
};
// On a restore, a channel with MORE than this many members does not get the
// eager away-sync WHO (see the 'userlist' handler). That WHO's reply is one
// verbose 352 line PER MEMBER — the heaviest thing a restore does, and what a
// big-channel reconnect turns into an [event-loop] stall — while NAMES packs
// many nicks per 353 line. In a channel this large per-member away dots matter
// least, and away-notify keeps active members' state live regardless; the only
// loss is that a member who was silently away before the reconnect reads as
// present until they next move. Read live (LURKER_RESTORE_WHO_MAX_MEMBERS; 0
// disables the restore WHO entirely). NOT a functional cap — a user /who and
// every fresh interactive join still WHO in full; this only trims the eager
// sync on the reconnect burst.
export const RESTORE_WHO_MAX_MEMBERS = 500;
// How long a link-loss re-attach waits for the engine to say what it holds
// before treating the session as gone and taking the ordinary reconnect ladder.
export const ENGINE_REATTACH_WAIT_MS = 10_000;
// System-buffer line for a shutdown detach, in place of "Disconnected" — which
// is exactly what did not happen.
export const DETACHED_LOG =
  'Detached — the engine is keeping this connection open for the next start';

// What makes a registration line the line it is: the command and its params,
// less the target. Tags are per-delivery (time, msgid, batch), the source is the
// server's name, and the target is OUR NICK — a server re-sending its ISUPPORT
// addresses it to the nick of the moment, so without dropping it every line
// would look new after a /nick. The replay rewrites the target anyway
// (bouncer.rewriteNumericTarget).
export function burstPayload(line: string): string {
  const afterSpace = (s: string) => {
    const sp = s.indexOf(' ');
    return sp === -1 ? s : s.slice(sp + 1);
  };
  let rest = line;
  if (rest.startsWith('@')) rest = afterSpace(rest);
  if (rest.startsWith(':')) rest = afterSpace(rest);
  const command = rest.indexOf(' ');
  if (command === -1) return rest;
  const target = rest.indexOf(' ', command + 1);
  return target === -1 ? rest.slice(0, command) : rest.slice(0, command) + rest.slice(target);
}
