// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Sniffs a stored thumbnail's format from its magic bytes. Stored thumbnails are
// a mix of JPEG and WebP (#560), so the current default cannot be assumed.
// Imports nothing from sharp: the export path uses this without the native image pipeline.

export interface ThumbnailFormat {
  mime: string;
  ext: string;
}

const WEBP: ThumbnailFormat = { mime: 'image/webp', ext: 'webp' };
const JPEG: ThumbnailFormat = { mime: 'image/jpeg', ext: 'jpg' };

// WebP is `RIFF` <4-byte length> `WEBP`. Anything else, including a truncated
// or empty blob, reads as JPEG, the pre-#560 format.
export function thumbnailFormat(blob: Buffer): ThumbnailFormat {
  const isWebp =
    blob.length >= 12 &&
    blob.toString('latin1', 0, 4) === 'RIFF' &&
    blob.toString('latin1', 8, 12) === 'WEBP';
  return isWebp ? WEBP : JPEG;
}
