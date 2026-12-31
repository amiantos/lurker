// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The idempotency keys of chat lines this server has taken, per user. A client
// that lost its socket before the ack cannot tell a line that went from one
// that did not, so it sends the line again under the same key; one found here
// is answered and not sent twice.
//
// Not the clientId: the native apps mint those from a counter that starts over
// on every launch, so one of theirs comes round again on a different line.
//
// In memory: a restart forgets them. A double post then needs the line to have
// gone, its ack to have been lost, and the restart to fall in the same gap.

// A bound on memory, not a limit a user meets: a client holds a line for as
// long as its socket is down, and no outage that long leaves the page open.
export const SENT_CLIENT_ID_TTL_MS = 24 * 60 * 60 * 1000;

// A UUID is 36. Longer is not ours, and is not stored.
const MAX_KEY_LENGTH = 128;

// The most one user's keys may number, the oldest going first. Far past what a
// day of typing makes; it is there for a client that mints them in a loop.
export const SENT_KEYS_PER_USER = 5000;

// userId → key → when it was taken. A Map keeps insertion order, so the
// oldest entries are the first.
const sent = new Map<number, Map<string, number>>();

function prune(ids: Map<string, number>, now: number): void {
  for (const [clientId, at] of ids) {
    if (now - at < SENT_CLIENT_ID_TTL_MS) break;
    ids.delete(clientId);
  }
}

export function wasSent(userId: number, key: unknown, now = Date.now()): boolean {
  if (typeof key !== 'string') return false;
  const ids = sent.get(userId);
  if (!ids) return false;
  prune(ids, now);
  if (ids.size === 0) sent.delete(userId);
  return ids.has(key);
}

export function noteSent(
  userId: number,
  key: unknown,
  now = Date.now(),
  perUser = SENT_KEYS_PER_USER,
): void {
  if (typeof key !== 'string' || !key || key.length > MAX_KEY_LENGTH) return;
  let ids = sent.get(userId);
  if (!ids) {
    ids = new Map();
    sent.set(userId, ids);
  }
  prune(ids, now);
  // Re-set, so a key told of twice is as young as its last telling.
  ids.delete(key);
  ids.set(key, now);
  for (const oldest of ids.keys()) {
    if (ids.size <= perUser) break;
    ids.delete(oldest);
  }
}

export function forgetSentClientIds(): void {
  sent.clear();
}
