// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// IRCv3 metadata (draft/metadata-2): parsing and vetting. ircConnection.ts owns
// the state and the wire.
//
// The spec's server message is `METADATA <target> <key> <vis> <value>`, but ergo
// (draft/metadata-3 behaviour under the -2 name) sends live updates as
// `761 RPL_KEYVALUE * <target> <key> * <value>` and deletes as
// `766 RPL_KEYNOTSET * <target> <key>`. Lists and syncs are a `metadata` batch
// of 761s.

import { isChannelTarget } from '../../../shared/channels.js';
import {
  METADATA_COLOR_KEY,
  METADATA_EXTRA_VALUE_MAX_CHARS,
  METADATA_KEY_RE,
  METADATA_TZ_KEY,
  normalizeMetadataColor,
  normalizeTimeZone,
  METADATA_SUB_KEYS,
  METADATA_VALUE_MAX_CHARS,
  type OwnMetadataWrite,
} from '../../../shared/metadataKeys.js';
import {
  NICK_METADATA_HIDEABLE,
  isNickMetadataKey,
  parseColorSlot,
} from '../../../shared/nickMetadata.js';
import { stripFormatting } from '../../../shared/textMatch.js';
import { parseLine } from '../bouncer/bouncerClientFilter.js';

export const METADATA_CAP = 'draft/metadata-2';

export { METADATA_SUB_KEYS };

// Pixels filled into the avatar key's `{size}` placeholder (IRCv3 registry):
// the size the previews decoder resizes to (lurker#1190).
export const AVATAR_SIZE = 256;

// Days a departed nick's record stays in the snapshot (#1246). On disk it
// stays while they have a line to dress.
export const METADATA_ABSENT_SNAPSHOT_DAYS = 30;

// Zero-width and joiner characters.
const INVISIBLE_RE = /[\u200b-\u200d\u2060\ufeff]/g;

export interface MetadataLimits {
  maxSubs: number | null;
  maxKeys: number | null;
  maxValueBytes: number | null;
  beforeConnect: boolean;
}

export function parseMetadataLimits(advertised: string | undefined | null): MetadataLimits {
  const out: MetadataLimits = {
    maxSubs: null,
    maxKeys: null,
    maxValueBytes: null,
    beforeConnect: false,
  };
  for (const part of (advertised ?? '').split(',')) {
    const [key, val] = part.split('=');
    if (key === 'before-connect') {
      out.beforeConnect = true;
      continue;
    }
    const n = Number(val);
    if (!Number.isFinite(n) || n < 0) continue;
    if (key === 'max-subs') out.maxSubs = n;
    else if (key === 'max-keys') out.maxKeys = n;
    else if (key === 'max-value-bytes') out.maxValueBytes = n;
  }
  return out;
}

export function isValidMetadataKey(key: string): boolean {
  return METADATA_KEY_RE.test(key);
}

/** The keys to SUB, trimmed to what the server allows. 0 means none. */
export function metadataSubKeysFor(limits: MetadataLimits): string[] {
  if (limits.maxSubs === null) return [...METADATA_SUB_KEYS];
  return METADATA_SUB_KEYS.slice(0, Math.max(0, Math.floor(limits.maxSubs)));
}

export interface MetadataChange {
  target: string;
  key: string;
  // null = the key was unset.
  value: string | null;
}

/**
 * Null for a line that isn't metadata. Handles `METADATA`, 761 (set or list
 * entry), 766 (unset) and 760 (WHOIS line).
 */
export function parseMetadataLine(command: string, params: string[]): MetadataChange | null {
  const cmd = command.toUpperCase();
  if (cmd === 'METADATA') {
    // METADATA <target> <key> <visibility> [<value>]; three params = unset.
    const [target, key] = params;
    if (!target || !key) return null;
    return { target, key, value: params.length >= 4 ? (params[3] ?? '') : null };
  }
  if (cmd === '761' || cmd === '760') {
    // <asker> <target> <key> <visibility> [<value>]
    const [, target, key] = params;
    if (!target || !key) return null;
    return { target, key, value: params[4] ?? '' };
  }
  if (cmd === '766') {
    // <asker> <target> <key> [:key not set]
    const [, target, key] = params;
    if (!target || !key) return null;
    return { target, key, value: null };
  }
  return null;
}

export type MetadataRecord = Record<string, string>;

function isHttpUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * Null means treat the key as unset. Only subscribed keys, plus `extra` keys a
 * bouncer client asked for, are kept, so a server can't grow the record
 * without bound.
 */
export function vetMetadataValue(
  key: string,
  raw: string | null,
  extra?: { has(key: string): boolean },
): string | null {
  if (raw === null) return null;
  const max =
    (Object.hasOwn(METADATA_VALUE_MAX_CHARS, key) ? METADATA_VALUE_MAX_CHARS[key] : undefined) ??
    (extra?.has(key) ? METADATA_EXTRA_VALUE_MAX_CHARS : undefined);
  if (max === undefined) return null;
  // Controls other than line breaks and NUL (mIRC formatting) are left for the
  // display layer.
  const value = raw.replace(/[\r\n\0]/g, '').trim();
  if (!value || value.length > max) return null;
  // A name of only formatting codes or invisible characters would print nothing.
  if (key === 'display-name' && !stripFormatting(value).replace(INVISIBLE_RE, '').trim()) {
    return null;
  }
  if (key === 'avatar' || key === 'homepage') {
    const sized = key === 'avatar' ? sizedAvatarUrl(value) : value;
    if (!isHttpUrl(sized)) return null;
    return key === 'avatar' ? sized : value;
  }
  return value;
}

/**
 * A value a user sets on another nick (#1449). `{ value: null }` hides theirs;
 * a null return is a refusal. A colour is a nick-palette slot, and an avatar
 * can only be hidden.
 */
export function vetNickMetadata(key: unknown, raw: string | null): { value: string | null } | null {
  if (!isNickMetadataKey(key)) return null;
  if (raw === null) return NICK_METADATA_HIDEABLE.has(key) ? { value: null } : null;
  if (key === 'avatar') return null;
  if (key === METADATA_COLOR_KEY) {
    const slot = parseColorSlot(raw.trim());
    return slot === null ? null : { value: String(slot) };
  }
  if (key === METADATA_TZ_KEY) {
    const zone = normalizeTimeZone(raw);
    return zone === null ? null : { value: zone };
  }
  const value = vetMetadataValue(key, raw);
  return value === null ? null : { value };
}

export function sizedAvatarUrl(url: string, size = AVATAR_SIZE): string {
  return url.replace(/\{size\}/g, String(size));
}

const ANY_KEY = { has: () => true };

/**
 * What to save for an own key (#1189): the value as typed (an avatar keeps its
 * `{size}`), null for an unset, undefined for a value Lurker wouldn't show,
 * which isn't saved so it isn't re-set on every connect.
 */
export function ownMetadataToSave(key: string, raw: string | null): string | null | undefined {
  if (!METADATA_KEY_RE.test(key)) return undefined;
  const value = (raw ?? '').replace(/[\r\n\0]/g, '').trim();
  if (!value) return null;
  return vetMetadataValue(key, value, ANY_KEY) === null ? undefined : value;
}

/**
 * An outgoing `METADATA <target> SET <key> [<value>]` or `METADATA <target>
 * CLEAR` aimed at self: `*`, or the own nick (halloy's form). A SET with no
 * value or an empty one is an unset, as ergo reads it.
 */
export function parseOwnMetadataWrite(
  line: string,
  isSelf: (target: string) => boolean,
): OwnMetadataWrite | null {
  const msg = parseLine(line);
  if (!msg || msg.command !== 'METADATA') return null;
  const [target, sub, key] = msg.params;
  if (!target || (target !== '*' && !isSelf(target))) return null;
  switch ((sub ?? '').toUpperCase()) {
    case 'CLEAR':
      return 'clear';
    case 'SET': {
      if (!key) return null;
      const value = msg.params[3];
      return { key: key.toLowerCase(), value: value ? value : null };
    }
    default:
      return null;
  }
}

// `avatarUrl` is minted (avatarProxy.ts): a CDN or proxy URL, or null when
// previews are off. Clients never see the origin URL: an avatar set by another
// user is an involuntary fetch, like a preview thumbnail.
export interface UserMetadataView {
  displayName?: string;
  avatarUrl?: string | null;
  pronouns?: string;
  homepage?: string;
  status?: string;
  // Lower-case `#rrggbb` (#1452). A client adapts it to its theme's nick
  // palette (shared/colorAdapt.ts) before painting.
  color?: string;
  // An IANA zone (#1450).
  tz?: string;
}

export interface ChannelMetadataView {
  displayName?: string;
  avatarUrl?: string | null;
}

export type AvatarMint = (origin: string) => string | null;

export function userMetadataView(record: MetadataRecord, mint: AvatarMint): UserMetadataView {
  const view: UserMetadataView = {};
  if (record['display-name']) view.displayName = record['display-name'];
  if (record.avatar) view.avatarUrl = mint(record.avatar);
  if (record.pronouns) view.pronouns = record.pronouns;
  if (record.homepage) view.homepage = record.homepage;
  if (record.status) view.status = record.status;
  // The record keeps both as the network sent them, for replay to bouncer
  // clients; the view carries the normalized form or nothing.
  const color = normalizeMetadataColor(record[METADATA_COLOR_KEY]);
  if (color) view.color = color;
  const tz = normalizeTimeZone(record[METADATA_TZ_KEY]);
  if (tz) view.tz = tz;
  return view;
}

export function channelMetadataView(record: MetadataRecord, mint: AvatarMint): ChannelMetadataView {
  const view: ChannelMetadataView = {};
  if (record['display-name']) view.displayName = record['display-name'];
  if (record.avatar) view.avatarUrl = mint(record.avatar);
  return view;
}

/** Whether a metadata target is a channel (else a nick, or `*` for self). */
export function isChannelMetadataTarget(target: string): boolean {
  return isChannelTarget(target);
}

// 760–775 are reserved for metadata; none belongs in the server buffer.
export const METADATA_NUMERICS = new Set([
  '760',
  '761',
  '762',
  '763',
  '764',
  '765',
  '766',
  '767',
  '768',
  '769',
  '770',
  '771',
  '772',
  '773',
  '774',
  '775',
]);
