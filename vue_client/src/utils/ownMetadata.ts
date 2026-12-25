// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The user's own IRCv3 metadata as saved per network (#1189).

import { api } from '../api.js';

export interface OwnMetadata {
  // Re-set after each connect.
  values: Record<string, string>;
  // Keys cleared on the server after each connect.
  unset: string[];
  // What the server has; null when the network is not connected or lacks metadata.
  live: Record<string, string> | null;
  // The saved avatar through the media proxy; null with previews off.
  avatarPreview: string | null;
}

const base = (networkId: number) => `/api/networks/${networkId}/metadata`;

export function fetchOwnMetadata(networkId: number): Promise<OwnMetadata> {
  return api<OwnMetadata>(base(networkId));
}

/** Save the keys named (null unsets one); the rest stay as saved. */
export function saveOwnMetadata(
  networkId: number,
  values: Record<string, string | null>,
): Promise<OwnMetadata> {
  return api<OwnMetadata>(base(networkId), { method: 'PUT', body: { values } });
}

export function clearOwnMetadata(networkId: number): Promise<OwnMetadata> {
  return api<OwnMetadata>(base(networkId), { method: 'DELETE' });
}
