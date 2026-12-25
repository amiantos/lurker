// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Uploaded avatar tile sets (#607): limits and name rules shared by both sides.
// A set is a zip of square images; the server normalises each to AVATAR_TILE_SIZE WebP.

export const AVATAR_SET_NAME_MAX = 40;
export const MAX_AVATAR_SETS_PER_USER = 5;
export const AVATAR_SET_MIN_TILES = 4;
export const AVATAR_SET_MAX_TILES = 256;
export const AVATAR_TILE_SIZE = 256;
export const AVATAR_TILE_EXT = 'webp';
// Zip size, entries walked, and one image's size before normalisation. yauzl enforces none of these.
export const AVATAR_SET_ZIP_MAX_BYTES = 24 * 1024 * 1024;
export const AVATAR_SET_ZIP_MAX_ENTRIES = 512;
export const AVATAR_SET_IMAGE_MAX_BYTES = 4 * 1024 * 1024;
// Decompressed bytes held across all images of one zip; compressible images expand far past the zip's size.
export const AVATAR_SET_UNPACKED_MAX_BYTES = 64 * 1024 * 1024;

export const RESERVED_AVATAR_SET_NAMES = [
  'default',
  'ealain',
  'plain',
  'initial',
  'plain (light)',
  'plain (dark)',
  'initial (light)',
  'initial (dark)',
];

export interface AvatarSetSummary {
  id: number;
  name: string;
  count: number;
  bytes: number;
  createdAt: string;
}

export function normalizeAvatarSetName(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ');
}

/** '' when the name is usable. */
export function avatarSetNameError(raw: string): string {
  const name = normalizeAvatarSetName(raw);
  if (!name) return 'name is required';
  if (name.length > AVATAR_SET_NAME_MAX) return `name is too long (max ${AVATAR_SET_NAME_MAX})`;
  if (RESERVED_AVATAR_SET_NAMES.includes(name.toLowerCase())) return `"${name}" is reserved`;
  return '';
}
