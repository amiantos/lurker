// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Which screen the mobile shell shows, as a pure function of the route (#200).

export type MobileScreen = 'list' | 'buffer' | 'members';

// Null for the buffer itself.
export type MobileSubScreen = 'members' | null;

/**
 * `sub` comes from the route name (`buffer-members`), not the path.
 * `hasActiveBuffer` holds the list on cold launch until the buffer arrives over the
 * WS, rather than showing an empty buffer shell.
 */
export function screenForRoute(
  id: unknown,
  sub: MobileSubScreen,
  hasActiveBuffer: boolean,
  isSystem = false,
  activeLacksId = false,
): MobileScreen {
  // `/system` has no id and exists before the server answers, so it stays reachable
  // while disconnected.
  if (isSystem) return 'buffer';
  // An optimistically opened buffer (a DM to a new nick) has no id, so no route can
  // name it, and the server creates the row only once a message is sent, which needs
  // this screen's composer.
  if (activeLacksId) return 'buffer';
  if (!id || !hasActiveBuffer) return 'list';
  return sub ?? 'buffer';
}
