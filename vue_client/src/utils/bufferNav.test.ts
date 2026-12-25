// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import { shouldPushBuffer, shouldLeaveMembers } from './bufferNav.js';

describe('shouldPushBuffer', () => {
  it('navigates to somewhere new', () => {
    expect(shouldPushBuffer(7, null, null)).toBe(true);
    expect(shouldPushBuffer(7, 8, null)).toBe(true);
  });

  it('stays put when the route already names the buffer', () => {
    // Loop guard: a route-driven activation targets the route that caused it.
    expect(shouldPushBuffer(7, 7, null)).toBe(false);
  });

  it('stays put when a push to the same buffer is already in flight', () => {
    expect(shouldPushBuffer(7, null, 7)).toBe(false);
  });

  it('IGNORES the route while a push is in flight', () => {
    // At /buffer/7, activating #b starts a push to /buffer/8 while the route
    // still reads 7. Re-activating #a(7) has to push, or /buffer/8 lands and
    // the inbound binding drags the user to #b.
    expect(shouldPushBuffer(7, 7, 8)).toBe(true);
  });
});

describe('shouldLeaveMembers', () => {
  it('holds when the activation IS the buffer the members route names', () => {
    // Cold refresh of /buffer/7/members: useBufferRoute activates buffer 7, and
    // navigating for that would bounce the user to the chat screen.
    expect(shouldLeaveMembers(7, '7')).toBe(false);
  });

  it('leaves for an activation of a different buffer', () => {
    // Send DM from the nick menu: holding would leave the old channel's member
    // list on screen.
    expect(shouldLeaveMembers(8, '7')).toBe(true);
  });

  it('leaves for an id-less activation, which can never be the routed buffer', () => {
    expect(shouldLeaveMembers(undefined, '7')).toBe(true);
    expect(shouldLeaveMembers(null, '7')).toBe(true);
  });
});
