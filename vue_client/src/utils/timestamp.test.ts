// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import { formatDateTime, formatFullDateTime, formatTimestamp } from './timestamp.js';

// A date-time string with no zone designator parses as local time, so the
// rendered hour does not depend on the runner's TZ.

describe('formatTimestamp 24-hour tokens', () => {
  it('renders the padded 24-hour clock', () => {
    expect(formatTimestamp('2026-05-21T09:07:03', 'HH:mm:ss')).toBe('09:07:03');
  });

  it('renders the unpadded 24-hour token', () => {
    expect(formatTimestamp('2026-05-21T09:07:03', 'H:mm')).toBe('9:07');
    expect(formatTimestamp('2026-05-21T13:07:03', 'H:mm')).toBe('13:07');
  });

  it('renders date tokens', () => {
    expect(formatTimestamp('2026-05-21T09:07:03', 'YYYY-MM-DD')).toBe('2026-05-21');
  });
});

describe('formatTimestamp 12-hour tokens', () => {
  it('renders afternoon hours as 12-hour with pm', () => {
    expect(formatTimestamp('2026-05-21T13:05:00', 'hh:mm a')).toBe('01:05 pm');
    expect(formatTimestamp('2026-05-21T13:05:00', 'h:mm A')).toBe('1:05 PM');
  });

  it('renders morning hours as 12-hour with am', () => {
    expect(formatTimestamp('2026-05-21T09:05:00', 'h:mm a')).toBe('9:05 am');
  });

  it('renders midnight as 12 am, not 0', () => {
    expect(formatTimestamp('2026-05-21T00:30:00', 'hh:mm a')).toBe('12:30 am');
    expect(formatTimestamp('2026-05-21T00:30:00', 'h:mm A')).toBe('12:30 AM');
  });

  it('renders noon as 12 pm, not 0', () => {
    expect(formatTimestamp('2026-05-21T12:00:00', 'hh:mm a')).toBe('12:00 pm');
  });

  it('wraps the late evening to single-digit 12-hour values', () => {
    expect(formatTimestamp('2026-05-21T23:45:00', 'h:mm A')).toBe('11:45 PM');
  });
});

describe('formatTimestamp guards', () => {
  it('returns an empty string for empty input or format', () => {
    expect(formatTimestamp('', 'HH:mm')).toBe('');
    expect(formatTimestamp('2026-05-21T09:07:03', '')).toBe('');
  });

  it('passes through non-token characters in the format string', () => {
    expect(formatTimestamp('2026-05-21T13:05:00', '[h:mm]')).toBe('[1:05]');
  });

  it('substitutes token letters even inside words — no literal escaping', () => {
    // Intended: a literal letter that collides with a token is replaced.
    expect(formatTimestamp('2026-05-21T13:05:00', 'at h:mm')).toBe('pmt 1:05');
  });
});

describe('formatDateTime clock', () => {
  // Local wall time, so the hour reads the same in any test timezone.
  const iso = new Date(2026, 11, 11, 15, 4).toISOString();

  it('prints a 24-hour time when asked', () => {
    const out = formatDateTime(iso, false);
    expect(out).toContain('15:04');
    expect(out).not.toMatch(/[ap]\.?m/i);
  });

  it('prints a 12-hour time when asked', () => {
    expect(formatDateTime(iso, true)).toMatch(/3:04\s*PM/i);
  });

  it('prints midnight as 00, not 24', () => {
    expect(formatDateTime(new Date(2026, 11, 11, 0, 4).toISOString(), false)).toContain('00:04');
  });
});

describe('formatFullDateTime', () => {
  // Local wall time, so it reads the same in any test timezone.
  const iso = new Date(2026, 11, 11, 15, 4, 9).toISOString();

  it('gives the weekday, the whole date and the time to the second (#1709)', () => {
    const out = formatFullDateTime(iso) ?? '';
    expect(out).toContain('Friday');
    expect(out).toContain('2026');
    expect(out).toContain('15:04:09');
  });

  it('follows the 12-hour clock when asked', () => {
    expect(formatFullDateTime(iso, true)).toMatch(/3:04:09\s*PM/i);
  });

  it('prints midnight as 00, not 24', () => {
    const midnight = new Date(2026, 11, 11, 0, 4, 9).toISOString();
    expect(formatFullDateTime(midnight)).toContain('00:04:09');
  });

  it('is undefined for a time it cannot read, so no empty tooltip shows', () => {
    expect(formatFullDateTime(undefined)).toBeUndefined();
    expect(formatFullDateTime('')).toBeUndefined();
    expect(formatFullDateTime('not a time')).toBeUndefined();
  });
});
