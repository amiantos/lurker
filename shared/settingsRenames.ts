// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Settings whose key or stored value was renamed, old → new. Read by the schema
// migration, by import (old archives) and by the settings write path (old
// clients).

import { currentAvatarSetId } from './avatarTiles.js';

export const RENAMED_SETTING_KEYS: Readonly<Record<string, string>> = {
  'look.message.compact.group_gap': 'look.message.modern.group_gap',
  'look.message.compact.line_height': 'look.message.modern.line_height',
  'look.message.compact.indent': 'look.message.modern.indent',
  'look.buffer.time_format_compact': 'look.buffer.time_format_modern',
  'look.buffer.date_format_compact': 'look.buffer.date_format_modern',
};

export function currentSettingKey(key: string): string {
  return Object.prototype.hasOwnProperty.call(RENAMED_SETTING_KEYS, key)
    ? RENAMED_SETTING_KEYS[key]
    : key;
}

export function withCurrentSettingKeys<T>(values: Record<string, T>): Record<string, T> {
  const out: Record<string, T> = {};
  // Old names first, so a map holding both ends on the new name's value.
  for (const [key, value] of Object.entries(values)) {
    if (currentSettingKey(key) !== key) out[currentSettingKey(key)] = value;
  }
  for (const [key, value] of Object.entries(values)) {
    if (currentSettingKey(key) === key) out[key] = value;
  }
  return out;
}

export const LAYOUT_SETTING_KEY = 'look.message.layout';

/**
 * Null for a value that no longer exists (`auto`, `standard`) and falls to the
 * default.
 */
export function currentLayoutValue(value: unknown): string | null {
  if (value === 'compact' || value === 'modern') return 'modern';
  if (value === 'traditional') return 'traditional';
  return null;
}

const AVATAR_SET_SETTING_KEY = 'look.avatars.set';

// `private` never opened a buffer for the sender, so it took the name
// chat.notice_buffer gives that rule (#1707). `auto` is the default, so a saved
// `private` is a row to drop, not to rewrite.
export const CTCP_MSGBUFFER_KEY = 'ctcp.msgbuffer';
export const CTCP_MSGBUFFER_RENAMED = { from: 'private', to: 'auto' } as const;

/**
 * Translates a write from a client built before the renames, so an old tab or
 * app build keeps working against an upgraded server.
 */
export function currentSettingWrite(key: string, value: unknown): [string, unknown] {
  const now = currentSettingKey(key);
  if (now === LAYOUT_SETTING_KEY && (value === 'auto' || value === 'standard')) {
    return [now, 'traditional'];
  }
  if (now === LAYOUT_SETTING_KEY && value === 'compact') return [now, 'modern'];
  if (now === AVATAR_SET_SETTING_KEY && typeof value === 'string') {
    return [now, currentAvatarSetId(value)];
  }
  if (now === CTCP_MSGBUFFER_KEY && value === CTCP_MSGBUFFER_RENAMED.from) {
    return [now, CTCP_MSGBUFFER_RENAMED.to];
  }
  return [now, value];
}
