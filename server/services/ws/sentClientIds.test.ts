// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeEach } from 'vitest';
import { SENT_CLIENT_ID_TTL_MS, forgetSentClientIds, noteSent, wasSent } from './sentClientIds.js';

describe('sentClientIds', () => {
  beforeEach(() => forgetSentClientIds());

  it('knows a clientId it was told of, for that user only', () => {
    noteSent(1, 'a', 1000);
    expect(wasSent(1, 'a', 1001)).toBe(true);
    expect(wasSent(2, 'a', 1001)).toBe(false);
    expect(wasSent(1, 'b', 1001)).toBe(false);
  });

  it('forgets one after the window, and keeps a younger one', () => {
    noteSent(1, 'old', 0);
    noteSent(1, 'young', 5000);
    expect(wasSent(1, 'old', SENT_CLIENT_ID_TTL_MS - 1)).toBe(true);
    expect(wasSent(1, 'old', SENT_CLIENT_ID_TTL_MS)).toBe(false);
    expect(wasSent(1, 'young', SENT_CLIENT_ID_TTL_MS)).toBe(true);
  });

  it('keeps a user’s newest keys when there are too many', () => {
    for (const key of ['a', 'b', 'c']) noteSent(1, key, 0, 2);
    expect(wasSent(1, 'a', 1)).toBe(false);
    expect(wasSent(1, 'b', 1)).toBe(true);
    expect(wasSent(1, 'c', 1)).toBe(true);
  });

  it('does not store what is not a key of ours', () => {
    noteSent(1, '', 0);
    noteSent(1, 42, 0);
    noteSent(1, 'x'.repeat(129), 0);
    expect(wasSent(1, '', 1)).toBe(false);
    expect(wasSent(1, 42, 1)).toBe(false);
    expect(wasSent(1, 'x'.repeat(129), 1)).toBe(false);
  });
});
