// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Metadata a user sets on somebody else, for their own eyes (#1449). Stored per
// user + network + nick; clients lay it over the wire record (`effectiveMetadata`).

import { METADATA_COLOR_KEY, METADATA_TZ_KEY } from './metadataKeys.js';

// In the order a picker offers them.
export const NICK_METADATA_KEYS = [
  'display-name',
  'avatar',
  METADATA_COLOR_KEY,
  METADATA_TZ_KEY,
] as const;
export type NickMetadataKey = (typeof NICK_METADATA_KEYS)[number];

// Keys where "hidden" is a value. An avatar can only be hidden.
export const NICK_METADATA_HIDEABLE: ReadonlySet<string> = new Set(['display-name', 'avatar']);

/**
 * A string is the user's value, null hides the other person's, an absent key
 * leaves it alone. A colour is a nick-palette slot (`"3"`), never a hex, so it
 * stays on-theme through a theme change.
 */
export type NickMetadataValues = Record<string, string | null>;

export function isNickMetadataKey(key: unknown): key is NickMetadataKey {
  return typeof key === 'string' && (NICK_METADATA_KEYS as readonly string[]).includes(key);
}

/** Null when the text isn't a palette slot. */
export function parseColorSlot(value: string | null | undefined): number | null {
  if (typeof value !== 'string' || !/^\d{1,4}$/.test(value)) return null;
  return Number(value);
}

interface OverlaidFields {
  displayName?: string;
  avatarUrl?: string | null;
  color?: string;
  tz?: string;
}

/**
 * The wire record with the user's own values laid over it. A client paints
 * `colorSlot` ahead of the wire `color`. Null when nothing is left to show.
 */
export function effectiveMetadata<T extends OverlaidFields>(
  wire: T | null | undefined,
  mine: NickMetadataValues | null | undefined,
): (T & { colorSlot?: number }) | null {
  if (!mine || Object.keys(mine).length === 0) return wire ?? null;
  const out = { ...wire } as T & { colorSlot?: number };
  if (Object.hasOwn(mine, 'display-name')) {
    const name = mine['display-name'];
    if (name) out.displayName = name;
    else delete out.displayName;
  }
  if (Object.hasOwn(mine, 'avatar') && mine.avatar === null) delete out.avatarUrl;
  const slot = parseColorSlot(mine[METADATA_COLOR_KEY]);
  if (slot !== null) out.colorSlot = slot;
  const zone = mine[METADATA_TZ_KEY];
  if (zone) out.tz = zone;
  return Object.keys(out).length ? out : null;
}
