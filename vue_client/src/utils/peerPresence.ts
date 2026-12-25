// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type { PeerPresenceEntry } from '../stores/networks.js';

type PeerPresenceRow = Pick<PeerPresenceEntry, 'state'>;

export function isPeerOffline(peer: PeerPresenceRow | null | undefined): boolean {
  return peer?.state === 'offline';
}

export function isPeerAway(peer: PeerPresenceRow | null | undefined): boolean {
  return peer?.state === 'away';
}

export function isPeerOnline(peer: PeerPresenceRow | null | undefined): boolean {
  return peer?.state === 'online' || peer?.state === 'back';
}
