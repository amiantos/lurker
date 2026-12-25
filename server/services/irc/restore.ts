// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Replies to the MODE and TOPIC a restore sends per channel. A synthesised join
// has to ask for them, and the server buffer would print each answer on every
// restart, so they are hidden per channel for RESTORE_QUIET_MS.
export const RESTORE_QUIET_NUMERICS = new Set(['221', '324', '329', '331', '332', '333']);
// Overridden by LURKER_RESTORE_QUIET_MS, read per restore.
export const RESTORE_QUIET_MS = 10_000;
// Restore steps run one channel at a time, each waiting for its replies. This is
// the fallback for a reply that never comes (a server that skips a numeric, or a
// channel only the engine still counts as joined).
// Overridden by LURKER_RESTORE_STEP_DEADLINE_MS, read per step.
export const RESTORE_STEP_DEADLINE_MS = 10_000;
// How long a step may hold its process-wide restoreGate slot while its requests
// are still queued (#1149). The step deadline counts from the last request
// going, so behind a long paste it cannot free the slot in time. The slot is
// then released, but the walk still waits
// for the requests to go: they are unpaced (rawQuiet), and channels queued
// behind one paste would burst past solanum's 20-line receive queue.
export const RESTORE_STEP_SLOT_CAP_MS = 60_000;
// Terminal reply of each request a restore step makes. `| undefined` because it
// is indexed by any numeric, including unmapped ones (the 329 after a 324).
export type RestoreReply = 'names' | 'topic' | 'mode';
export const RESTORE_REPLY_OF: Record<string, RestoreReply | undefined> = {
  '366': 'names', // RPL_ENDOFNAMES
  '331': 'topic', // RPL_NOTOPIC
  '332': 'topic', // RPL_TOPIC
  '324': 'mode', // RPL_CHANNELMODEIS
};
// A restored channel with more members than this skips the eager away-sync WHO:
// one 352 line per member stalls the event loop on a big reconnect. A user /who
// and a fresh join still WHO in full. Overridden by
// LURKER_RESTORE_WHO_MAX_MEMBERS; 0 skips the restore WHO for every channel.
export const RESTORE_WHO_MAX_MEMBERS = 500;
// How long a link-loss re-attach waits for the engine to report what it holds
// before falling back to an ordinary reconnect.
export const ENGINE_REATTACH_WAIT_MS = 10_000;
// System-buffer line for a shutdown detach, in place of "Disconnected".
export const DETACHED_LOG =
  'Detached — the engine is keeping this connection open for the next start';

// Identity of a registration line: command and params, less the target. Tags are
// per-delivery, and the target is the current nick: kept, a re-sent ISUPPORT
// would look new after a /nick.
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
