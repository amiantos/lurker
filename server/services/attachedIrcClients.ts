// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Bouncer-attached IRC clients that count as the user on a network: bound to it
// and not marked `AWAY *`. IrcConnection asks before leaving a CTCP request to
// them (#932). The bouncer injects the counter to avoid a circular import.

type Counter = (userId: number, networkId: number) => number;

let counter: Counter | null = null;

/** Null when no bouncer runs. */
export function setAttachedIrcClientCounter(count: Counter | null): void {
  counter = count;
}

export function attachedIrcClients(userId: number, networkId: number): number {
  return counter ? counter(userId, networkId) : 0;
}
