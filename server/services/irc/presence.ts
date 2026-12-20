// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

export interface AwayState {
  active: boolean;
  message: string | null;
  since: string | null;
  autoSet: boolean;
  backAt: string | null;
}

// The watch limit a MONITOR ISUPPORT token gives. irc-framework stores a token
// without a value as `true`, and the spec reads MONITOR with no value as no
// limit. 0 means the network doesn't offer MONITOR.
export function monitorLimitFromIsupport(token: unknown): number {
  if (token === true || token === '') return Infinity;
  const n = Number(token);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

// Why a nick is on the presence watch list. Only 'dm' today; the reason set is
// reference-counted (see IrcConnection.trackedPeers) so a future second reason
// (e.g. favorites) shares the MONITOR watch + peer_presence_state row.
export type TrackReason = 'dm';

export interface PeerWatch {
  reasons: Set<TrackReason>;
}
