// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// What a driver is handed to upload: a temp file (passthrough text and media,
// possibly hundreds of MB) or an in-memory buffer (optimized image output).
//
// undici does not propagate backpressure into a request body: fetch() buffers
// the whole source however it is supplied. Upload paths post through
// multipart.ts (node http + stream.pipeline) and must not use fetch.

import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';

export type UploadSource =
  | { kind: 'buffer'; data: Buffer }
  | { kind: 'file'; path: string; size: number };

export function bufferSource(data: Buffer): UploadSource {
  return { kind: 'buffer', data };
}

export function fileSource(path: string, size: number): UploadSource {
  return { kind: 'file', path, size };
}

export function sizeOf(source: UploadSource): number {
  return source.kind === 'buffer' ? source.data.length : source.size;
}

/** Fresh each call: a retry re-reads from the start, and a consumed stream
 *  cannot be rewound. */
export function streamOf(source: UploadSource): Readable {
  return source.kind === 'buffer' ? Readable.from([source.data]) : fs.createReadStream(source.path);
}

/** Hex sha256 of the bytes, streamed. */
export async function hashOf(source: UploadSource): Promise<string> {
  if (source.kind === 'buffer') {
    return createHash('sha256').update(source.data).digest('hex');
  }
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(source.path)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
}

/** Replaces whatever is at `dest`. A file source is renamed, falling back to a
 *  copy across devices (EXDEV); a buffer source is written. */
export async function moveTo(source: UploadSource, dest: string): Promise<void> {
  if (source.kind === 'buffer') {
    await fs.promises.writeFile(dest, source.data, { mode: 0o644 });
    return;
  }
  try {
    await fs.promises.rename(source.path, dest);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
    await fs.promises.copyFile(source.path, dest);
    await fs.promises.unlink(source.path).catch(() => {});
  }
  await fs.promises.chmod(dest, 0o644).catch(() => {});
}
