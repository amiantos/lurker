// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// IRCv3 metadata key names and value limits (#607, #1189), shared by the
// server's vetting (ircMetadata.ts) and the profile editor.

export const METADATA_KEY_RE = /^[a-z0-9_./-]+$/;

// The time zone key is the one proposed for the IRCv3 registry
// (ircv3/ircv3.github.io#659).
export const METADATA_COLOR_KEY = 'color';
export const METADATA_TZ_KEY = 'timezone';

// In order of preference: a server with a small `max-subs` grants the first.
// A `color` is adapted to the theme's nick palette, never painted as sent
// (#607, #1452).
export const METADATA_SUB_KEYS = [
  'display-name',
  'avatar',
  'pronouns',
  'homepage',
  'status',
  METADATA_COLOR_KEY,
  METADATA_TZ_KEY,
];

// Values longer than this are dropped rather than truncated: a truncated URL
// is a different URL, and a truncated name reads as someone else's.
export const METADATA_VALUE_MAX_CHARS: Readonly<Record<string, number>> = {
  'display-name': 64,
  pronouns: 64,
  status: 200,
  homepage: 2048,
  avatar: 2048,
  // Colour and zone are stored as sent; userMetadataView normalises them for
  // clients, and a bouncer client gets the network's spelling.
  [METADATA_COLOR_KEY]: 64,
  [METADATA_TZ_KEY]: 64,
};

/**
 * Lower-case `#rrggbb`, or null. Only `#rgb` and `#rrggbb` are read: a CSS
 * name or `rgb()` would need a CSS parser on every platform.
 */
export function normalizeMetadataColor(value: string | null | undefined): string | null {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec((value ?? '').trim());
  if (!m) return null;
  const hex = m[1].toLowerCase();
  return `#${hex.length === 3 ? [...hex].map((c) => c + c).join('') : hex}`;
}

// Checked before Intl sees the value: Intl also takes a bare offset
// (`+01:00`), which is not a zone and has no DST.
const TIME_ZONE_RE = /^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*$/;

// Lower-cased zone name to the runtime's spelling.
let zonesByLower: Map<string, string> | null = null;
function listedZone(lower: string): string | undefined {
  if (!zonesByLower) {
    zonesByLower = new Map();
    try {
      for (const zone of Intl.supportedValuesOf('timeZone'))
        zonesByLower.set(zone.toLowerCase(), zone);
    } catch {
      // Runtime too old to list zones: they keep the spelling given.
    }
  }
  return zonesByLower.get(lower);
}

/**
 * An IANA zone this runtime knows, with only its case corrected, or null.
 * `resolvedOptions().timeZone` is returned only when it differs in case alone:
 * it gives a renamed zone's old name (`Europe/Kyiv` as `Europe/Kiev`) and an
 * alias another place entirely.
 */
export function normalizeTimeZone(value: string | null | undefined): string | null {
  const zone = (value ?? '').trim();
  if (!zone || zone.length > 64 || !TIME_ZONE_RE.test(zone)) return null;
  let canonical: string;
  try {
    canonical = new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
  const lower = zone.toLowerCase();
  return listedZone(lower) ?? (canonical.toLowerCase() === lower ? canonical : zone);
}

// The limit for a key Lurker doesn't show.
export const METADATA_EXTRA_VALUE_MAX_CHARS = 512;

// A null value unsets the key.
export type OwnMetadataWrite = { key: string; value: string | null } | 'clear';

/**
 * Null when own metadata can be set. soju offers the cap with max-keys=0 and
 * refuses a SET on `*`.
 */
export function ownMetadataRefusal(
  connected: boolean,
  limits: { maxKeys: number | null } | null | undefined,
): string | null {
  if (!connected) return 'not connected';
  if (!limits) return "this network doesn't support IRCv3 metadata";
  if (limits.maxKeys === 0) return "this network doesn't keep metadata for you";
  return null;
}

/** Characters that print nothing: a display name of only these is no name. */
export const METADATA_INVISIBLE_RE = /[\u200b-\u200d\u2060\ufeff]/g;
