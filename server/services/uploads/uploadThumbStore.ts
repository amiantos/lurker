// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Stores an upload's thumbnail with the uploader that holds the upload, for an
// uploader whose policy hosts thumbnails instead of a BLOB in the DB.

import { bufferSource } from '../uploadProviders/source.js';
import { thumbnailFormat } from '../media/thumbnailFormat.js';
import type { UploadDriver } from '../uploadProviders/index.js';

/** The local driver returns a root-relative path unless its own public_base_url
 *  made it absolute; remote drivers always return an absolute URL. */
export function absolutizeUrl(url: string, storesRemotely: boolean, baseUrl: () => string): string {
  if (storesRemotely || !url.startsWith('/')) return url;
  const base = baseUrl();
  return base ? base + url : url;
}

/** Null when the driver gave no URL. Rejects as the driver does; callers fall
 *  back to the BLOB. */
export type ThumbStore = (bytes: Buffer) => Promise<string | null>;

export function remoteThumbStore(
  driver: UploadDriver,
  driverConfig: Record<string, string>,
  baseUrl: () => string,
): ThumbStore {
  return async (bytes) => {
    // The dropper verifies the claimed mime against the magic bytes and 415s
    // a mismatch, so the format is sniffed from the bytes.
    const thumbFmt = thumbnailFormat(bytes);
    const tRes = await driver.upload(
      bufferSource(bytes),
      {
        filename: `thumb.${thumbFmt.ext}`,
        mime: thumbFmt.mime,
        contentClass: 'image',
        kind: 'thumb',
      },
      driverConfig,
    );
    return tRes && typeof tRes.url === 'string'
      ? absolutizeUrl(tRes.url, driver.capabilities.storesRemotely, baseUrl)
      : null;
  };
}
