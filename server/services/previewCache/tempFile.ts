// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Stages bytes on disk for both cache backends. Streamed, never buffered:
// buffering held up to two copies of an 8 MB image per `mediaPool` slot, and an
// `s3` store is not awaited, so its buffer would outlive the slot.

import crypto from 'crypto';
import fsSync from 'fs';
import fs from 'fs/promises';
import path from 'path';

export interface TempFile {
  path: string;
  write(chunk: Buffer): void;
  /** Reports whether the bytes are intact. The file is the caller's to move or
   *  delete afterwards; a `false` has already cleaned up. */
  close(): Promise<boolean>;
  /** Safe to call twice. */
  discard(): Promise<void>;
}

export async function openTempFile(dir: string, name: string): Promise<TempFile | null> {
  // Random, not pid+timestamp: writes of the same key can be concurrent, and two
  // sharing a temp path publish a file matching neither.
  const tmp = path.join(dir, `${name}.${crypto.randomUUID()}.tmp`);
  let handle: fsSync.WriteStream;
  try {
    await fs.mkdir(dir, { recursive: true });
    handle = fsSync.createWriteStream(tmp);
  } catch {
    return null;
  }
  // A write error (ENOSPC, EROFS) must not become an unhandled 'error' event; it
  // is recorded and makes close() report false.
  let broken = false;
  handle.on('error', () => {
    broken = true;
  });

  let done = false;
  /**
   * Waits on `close`, not `end`'s callback: `finish` never fires on a stream
   * that errored. A stream destroyed earlier has already emitted `close`, hence
   * the check before listening.
   */
  const closeStream = () =>
    new Promise<void>((resolve) => {
      if (handle.closed || handle.destroyed) {
        resolve();
        return;
      }
      handle.once('close', () => resolve());
      handle.end();
    });

  return {
    path: tmp,
    write(chunk: Buffer): void {
      if (done || broken) return;
      // Backpressure is not awaited: the response is being piped to the reader
      // and must not wait on disk. The transfer's cap bounds the stream's buffer.
      handle.write(chunk);
    },
    async close(): Promise<boolean> {
      if (done) return false;
      done = true;
      await closeStream();
      if (broken) {
        await fs.unlink(tmp).catch(() => {});
        return false;
      }
      return true;
    },
    async discard(): Promise<void> {
      if (!done) {
        done = true;
        await closeStream();
      }
      // A leftover temp file is invisible to the index and so to eviction.
      await fs.unlink(tmp).catch(() => {});
    },
  };
}
