// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Storage-key builder for drivers that mint their own keys (`mintsKeys`).
// The random segment locates the file; the trailing original name is decorative,
// so a traversal attempt in the name cannot escape the key.

import { randomBytes } from 'crypto';

// 48 bits of randomness keeps keys non-guessable and non-enumerable.
const RANDOM_BYTES = 6;
const SEGMENT_MAX = 96;
// Must stay within the local serving route's KEY_RE ([a-z0-9]{1,16},
// routes/localUploads.ts) or a minted key becomes unservable.
const EXT_MAX = 16;

export function randomId(): string {
  return randomBytes(RANDOM_BYTES).toString('hex');
}

/**
 * Dot-only results ("..", ".") collapse to `fallback` so a proxy cannot be
 * tricked into path traversal.
 */
export function sanitizeSegment(name: string, fallback = 'file'): string {
  let s = (name || '').replace(/[^A-Za-z0-9._-]+/g, '-');
  s = s.replace(/^[-.]+/, '').replace(/[-.]+$/, '');
  if (s === '' || /^\.+$/.test(s)) return fallback;
  if (s.length > SEGMENT_MAX) s = s.slice(0, SEGMENT_MAX);
  return s;
}

export interface BuildObjectKeyOpts {
  // Leading namespace, e.g. 'thumbs'.
  prefix?: string;
  // From the pipeline output, never the client's claim. No leading dot.
  ext: string;
  // Kept as a cosmetic trailing segment (#517); omit for a random-only key.
  originalBasename?: string;
}

/**
 * Key shapes (The Lounge's `<random>/<name>` layout):
 *   default:  {prefix}/{random}.{ext}
 *   preserve: {prefix}/{random}/{sanitized-basename}.{ext}
 */
export function buildObjectKey({ prefix, ext, originalBasename }: BuildObjectKeyOpts): string {
  const rnd = randomId();
  const cleanExt =
    (ext || 'bin')
      .replace(/[^A-Za-z0-9]+/g, '')
      .toLowerCase()
      .slice(0, EXT_MAX) || 'bin';
  const p = prefix ? `${prefix.replace(/^\/+|\/+$/g, '')}/` : '';
  if (originalBasename != null && originalBasename !== '') {
    const base = sanitizeSegment(originalBasename.replace(/\.[^.]+$/, ''), 'file');
    return `${p}${rnd}/${base}.${cleanExt}`;
  }
  return `${p}${rnd}.${cleanExt}`;
}
