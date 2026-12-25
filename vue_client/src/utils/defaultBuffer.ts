// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

/**
 * Desktop falls back to the system buffer instead of a blank pane (#355).
 *
 * The route check matters: on a cold deep link activeKey is null at mount
 * because resolving `/buffer/7` needs the socket (#744). Falling back then
 * pushes `/buffer/<system>` over the URL the user opened.
 *
 * Not solved in useBufferRoute by freezing the URL while a resolution is
 * pending: a click on another buffer mid-resolve must still win.
 */
export function shouldOpenSystemBufferOnLoad(
  activeKey: string | null | undefined,
  routeBufferId: unknown,
): boolean {
  return activeKey == null && routeBufferId == null;
}
