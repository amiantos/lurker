// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// DCC downloads (#270) land under <root>/<username>/. The remote peer chooses
// the SEND filename: sanitizeDccFilename is the security boundary.

import fs from 'fs';
import path from 'path';
import { capUtf8, utf8Bytes } from '../../utils/capUtf8.js';
import { FREE_DISK_FLOOR_BYTES } from '../../utils/diskSpace.js';

// ext4 and APFS allow 255 bytes per name, not 255 characters (#1051).
const MAX_FILENAME_BYTES = 255;
// When a name is cut, an extension up to this long is kept whole. A longer one
// is cut along with the rest of the name.
const MAX_EXT_BYTES = 16;
const FALLBACK_NAME = 'dcc-download';

/** Null when unset: downloads cannot run. */
export function dccRoot(): string | null {
  const raw = (process.env.LURKER_DCC_DIR ?? '').trim();
  return raw === '' ? null : raw;
}

/** <root>/<username>, the name sanitized like a filename. Null when no root is
 *  configured. */
export function dccUserDir(username: string): string | null {
  const root = dccRoot();
  return root ? path.join(root, sanitizeDccFilename(username)) : null;
}

function splitExt(name: string): { base: string; ext: string } {
  const ext = path.extname(name);
  if (ext === '' || utf8Bytes(ext) > MAX_EXT_BYTES) return { base: name, ext: '' };
  return { base: name.slice(0, -ext.length), ext };
}

// Only `base` is cut to fit: the collision counter and the extension survive.
function fitName(base: string, ext: string, suffix = ''): string {
  const room = MAX_FILENAME_BYTES - utf8Bytes(suffix) - utf8Bytes(ext);
  const cut = capUtf8(base, room);
  // Trimmed only after a cut: a trailing space the name came with is kept.
  return (cut === base ? base : cut.trimEnd()) + suffix + ext;
}

// The suffix goes before the extension, whatever its length, when the result
// fits. Only a name that has to be cut gets the short-extension rule.
function withSuffix(name: string, suffix: string): string {
  const ext = path.extname(name);
  const whole = name.slice(0, name.length - ext.length) + suffix + ext;
  if (utf8Bytes(whole) <= MAX_FILENAME_BYTES) return whole;
  const split = splitExt(name);
  return fitName(split.base, split.ext, suffix);
}

/**
 * Reduces a peer-chosen filename to a single path component: non-empty, no
 * separator of either kind, never '.' or '..', so it cannot escape the user's
 * directory.
 */
export function sanitizeDccFilename(raw: string): string {
  let name = raw.replace(/\\/g, '/');
  name = name.slice(name.lastIndexOf('/') + 1);
  name = [...name]
    .filter((ch) => {
      const c = ch.charCodeAt(0);
      return c >= 0x20 && c !== 0x7f;
    })
    .join('');
  name = name.trim();
  if (utf8Bytes(name) > MAX_FILENAME_BYTES) {
    const { base, ext } = splitExt(name);
    name = fitName(base, ext);
  }
  // Checked after the cut, which can leave one of these: '..' followed by a run
  // of combining marks keeps only the first '.'.
  if (name === '' || name === '.' || name === '..') return FALLBACK_NAME;
  return name;
}

/**
 * De-collides with " (n)" before the extension, so a repeat download never
 * overwrites.
 */
export function resolveDccDestination(
  username: string,
  rawFilename: string,
  // A path a transfer row already owns, written yet or not: two offers of one
  // name accepted before either writes would otherwise share a path (#1125).
  claimed: (p: string) => boolean = () => false,
): string {
  const userDir = dccUserDir(username);
  if (!userDir) throw new Error('DCC download directory is not configured (set LURKER_DCC_DIR)');
  fs.mkdirSync(userDir, { recursive: true });

  const taken = (p: string) => fs.existsSync(p) || claimed(p);
  const safeName = sanitizeDccFilename(rawFilename);
  let candidate = path.join(userDir, safeName);
  if (taken(candidate)) {
    let n = 1;
    do {
      candidate = path.join(userDir, withSuffix(safeName, ` (${n})`));
      n += 1;
    } while (taken(candidate));
  }
  const rel = path.relative(userDir, candidate);
  // An escape is '..' as a whole path segment; a name that starts with two dots
  // ('..mkv', '...') is an ordinary file.
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error('refusing unsafe DCC destination path');
  }
  return candidate;
}

/**
 * Removes a deleted account's files (#1152) path by path, never the folder
 * recursively: two accounts can share one (a case-twin on a case-insensitive
 * disk, two names that sanitize alike). Paths outside the folder are left alone.
 */
export function removeDccFilesOf(username: string, paths: readonly string[]): number {
  const userDir = dccUserDir(username);
  if (!userDir) return 0;
  const inside = (p: string) => {
    const rel = path.relative(userDir, p);
    return rel !== '' && !rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel);
  };
  let removed = 0;
  for (const p of paths) {
    if (!inside(p) || !fs.existsSync(p)) continue;
    try {
      fs.rmSync(p, { force: true });
      removed++;
    } catch (err) {
      console.warn(`[dcc] couldn't remove ${p}:`, err);
    }
  }
  try {
    fs.rmdirSync(userDir); // only when empty
  } catch {
    // Not empty, or never made.
  }
  return removed;
}

/** Free space a transfer's advertised size must leave on the download disk
 *  (#1125). */
export const DCC_FREE_DISK_FLOOR_BYTES = FREE_DISK_FLOOR_BYTES;

/** Null when there is no file. Symlinks count as themselves. */
export function dccFileBytes(p: string | null): number | null {
  if (!p) return null;
  try {
    return fs.lstatSync(p).size;
  } catch {
    return null;
  }
}
