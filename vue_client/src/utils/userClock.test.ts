// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useSettingsStore } from '../stores/settings.js';
import { userDateTime } from './userClock.js';

describe('userDateTime', () => {
  beforeEach(() => setActivePinia(createPinia()));

  // Local wall time, so the hour reads the same in any test timezone.
  const iso = new Date(2026, 11, 11, 15, 4).toISOString();

  it('is 24-hour by default, as the message timestamps are', () => {
    expect(userDateTime(iso)).toContain('15:04');
  });

  it('is 12-hour under a 12-hour timestamp format', () => {
    useSettingsStore().values['look.buffer.time_format'] = 'h:mm a';
    expect(userDateTime(iso)).toMatch(/3:04\s*PM/i);
  });

  it('is 24-hour where the timestamp column is hidden', () => {
    useSettingsStore().values['look.buffer.time_format'] = '';
    expect(userDateTime(iso)).toContain('15:04');
  });

  it('gives nothing for a time that does not parse', () => {
    expect(userDateTime('soon')).toBe('');
  });
});
