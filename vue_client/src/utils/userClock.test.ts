// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useViewport } from '../composables/useViewport.js';
import { useSettingsStore } from '../stores/settings.js';
import { formatDateTime } from './timestamp.js';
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

  it("is the locale's clock where the timestamps show no hour", () => {
    useSettingsStore().values['look.buffer.time_format'] = '';
    expect(userDateTime(iso)).toBe(formatDateTime(iso));
  });

  it("follows the modern layout's format while that layout is on", () => {
    const settings = useSettingsStore();
    settings.values['look.message.layout'] = 'modern';
    settings.values['look.buffer.time_format_modern'] = 'h:mm a';
    expect(userDateTime(iso)).toMatch(/3:04\s*PM/i);
    settings.values['look.message.layout'] = 'traditional';
    expect(userDateTime(iso)).toContain('15:04');
  });

  it("follows the modern layout's format at phone width, whatever the layout", () => {
    const { isMobile } = useViewport();
    isMobile.value = true;
    try {
      useSettingsStore().values['look.buffer.time_format_modern'] = 'h:mm a';
      expect(userDateTime(iso)).toMatch(/3:04\s*PM/i);
    } finally {
      isMobile.value = false;
    }
  });

  it('gives nothing for a time that does not parse', () => {
    expect(userDateTime('soon')).toBe('');
  });
});
