// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import { screenForRoute, type MobileSubScreen } from './mobileScreen.js';

describe('screenForRoute', () => {
  it('shows the system console from /system, with or without an id', () => {
    // The app-scoped buffer exists before the server answers, so it routes by
    // name and is reachable while disconnected.
    expect(screenForRoute(undefined, null, true, true)).toBe('buffer');
    expect(screenForRoute(undefined, null, false, true)).toBe('buffer');
  });

  it.each([
    ['at /', undefined, null, true, 'list'],
    ['on a buffer', '7', null, true, 'buffer'],
    ['on its members list', '7', 'members', true, 'members'],
  ])('%s', (_label, id, sub, active, expected) => {
    expect(screenForRoute(id, sub as MobileSubScreen, active as boolean)).toBe(expected);
  });

  it('shows an optimistically opened buffer that has no address yet', () => {
    // "Send DM" to a new nick creates a buffer with no row id until a message is
    // sent; routing to `/` left the DM unreachable from the list.
    expect(screenForRoute(undefined, null, true, false, true)).toBe('buffer');
    expect(screenForRoute('7', 'members', true, false, true)).toBe('buffer');
  });

  it('holds on the list while a routed buffer is still resolving', () => {
    // Cold launch from a bookmark or notification: the route names a buffer
    // seconds before the WS delivers it.
    expect(screenForRoute('7', null, false)).toBe('list');
    expect(screenForRoute('7', 'members', false)).toBe('list');
  });

  it('falls back to the list when the active buffer goes away', () => {
    // Closing the buffer or removing its network nulls activeKey (#137).
    expect(screenForRoute('7', 'members', false)).toBe('list');
  });
});
