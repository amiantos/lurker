// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import { UPLOAD_KINDS, extraMimesForKind, isUploadKind, mimeMatchesKind } from './uploadKinds.js';

describe('mimeMatchesKind', () => {
  it('matches on the kind prefix', () => {
    expect(mimeMatchesKind('image/webp', 'image')).toBe(true);
    expect(mimeMatchesKind('video/mp4', 'video')).toBe(true);
    expect(mimeMatchesKind('audio/mpeg', 'audio')).toBe(true);
    expect(mimeMatchesKind('text/plain', 'text')).toBe(true);
    expect(mimeMatchesKind('text/markdown', 'text')).toBe(true);
  });

  // IANA files JSON under `application/`, so a prefix match misses it (#788).
  it('matches JSON under text, which its prefix does not', () => {
    expect(mimeMatchesKind('application/json', 'text')).toBe(true);
  });

  it('does not let an extra mime leak into another kind', () => {
    for (const kind of ['image', 'video', 'audio'] as const) {
      expect(mimeMatchesKind('application/json', kind)).toBe(false);
    }
  });

  it('is not a blanket application/ pass', () => {
    expect(mimeMatchesKind('application/pdf', 'text')).toBe(false);
    expect(mimeMatchesKind('application/zip', 'text')).toBe(false);
  });

  it('will not match a mime that only starts with the kind name', () => {
    expect(mimeMatchesKind('imagefoo/bar', 'image')).toBe(false);
    expect(mimeMatchesKind('textual/plain', 'text')).toBe(false);
  });

  it('treats a missing mime as matching nothing', () => {
    for (const kind of UPLOAD_KINDS) {
      expect(mimeMatchesKind(null, kind)).toBe(false);
      expect(mimeMatchesKind('', kind)).toBe(false);
    }
  });

  // The server puts extras into a SQL clause; a LIKE metacharacter would be a bug there.
  it('exposes extras as plain literal mimes', () => {
    for (const kind of UPLOAD_KINDS) {
      for (const mime of extraMimesForKind(kind)) {
        expect(mime).toMatch(/^[a-z]+\/[a-z0-9.+-]+$/);
        // An extra its own prefix covers means the table and the kind list have drifted.
        expect(mime.startsWith(`${kind}/`)).toBe(false);
      }
    }
  });
});

describe('isUploadKind', () => {
  it('accepts exactly the declared kinds', () => {
    for (const kind of UPLOAD_KINDS) expect(isUploadKind(kind)).toBe(true);
  });

  // It guards a query parameter that becomes part of a SQL clause.
  it('rejects anything else', () => {
    for (const value of ['', 'texts', 'TEXT', 'application', null, undefined, 7, {}]) {
      expect(isUploadKind(value)).toBe(false);
    }
  });
});
