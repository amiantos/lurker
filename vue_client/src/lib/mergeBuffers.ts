// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Merge buffers (#1007), the parts with no page in them: which buffers can be
// merged with which, and why the server said no.

export interface MergeCandidate {
  id: number;
  networkId: number;
  kind: string;
  target: string;
}

/** A conversation the server will merge: a channel or a DM it has an id for.
 *  Not the server and system buffers, and not a DCC chat. */
export function isMergeable<T extends { id?: number; networkId: number | null; kind: string }>(
  b: T,
): b is T & MergeCandidate {
  return b.id != null && b.networkId != null && (b.kind === 'channel' || b.kind === 'dm');
}

/** What `into` can take: the same kind on the same network, itself aside. A
 *  channel the user is in is offered too and refused by the server, which is
 *  the one that knows: this client's `joined` is a mirror, and can lag. */
export function mergeSources(
  into: MergeCandidate,
  all: readonly MergeCandidate[],
): MergeCandidate[] {
  return all.filter(
    (b) => b.id !== into.id && b.networkId === into.networkId && b.kind === into.kind,
  );
}

/** The server's refusal `code`, in words. */
export function mergeRefusal(code: string | undefined, fallback: string): string {
  switch (code) {
    case 'not_found':
      return 'No such buffer.';
    case 'joined':
      return 'You are in that channel. Part it first.';
    case 'same_buffer':
      return 'That is the same buffer.';
    case 'kind':
      return 'Only a channel into a channel, or a DM into a DM.';
    case 'different_network':
      return 'Both buffers have to be on one network.';
    default:
      return fallback;
  }
}
