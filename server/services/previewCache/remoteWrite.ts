// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The staged-write scaffold every remote backend shares. Invariants: the staging
// file is unlinked on every commit exit, and the in-flight slot is settled once.

import fs from 'fs/promises';
import { openTempFile } from './tempFile.js';
import { tryAcquireStoreSlot, warnOnce } from './inflight.js';

/** `commit` takes the content type because remote backends store it on the object. */
export interface RemoteWriter {
  write(chunk: Buffer): void;
  commit(contentType: string): Promise<boolean>;
  abort(): Promise<void>;
}

/**
 * Staged to a file, not the heap: the backends need the full payload before
 * sending (SigV4 hashes it; multipart declares an exact Content-Length).
 * The route does not await `commit` and frees its `mediaPool` slot on response
 * close, so `send` runs outside that pool: hence the separate slot ceiling.
 */
export async function openStagedRemoteWrite(
  stagingDir: string,
  key: string,
  label: string,
  send: (stagedPath: string, size: number, contentType: string) => Promise<boolean>,
): Promise<RemoteWriter | null> {
  // Acquired before the staging file is opened, so concurrent opens cannot overshoot the ceiling.
  const settle = tryAcquireStoreSlot();
  if (!settle) return null;

  const staged = await openTempFile(stagingDir, key);
  if (!staged) {
    settle();
    return null;
  }

  return {
    write(chunk: Buffer): void {
      staged.write(chunk);
    },
    async commit(contentType: string): Promise<boolean> {
      if (!(await staged.close())) {
        settle();
        return false;
      }
      try {
        const { size } = await fs.stat(staged.path);
        return await send(staged.path, size, contentType);
      } catch (err) {
        warnOnce(`${label} store failed: ${(err as Error)?.message ?? err}`);
        return false;
      } finally {
        // Neither the index nor eviction knows the staging file, so a leak is unrecoverable.
        await fs.unlink(staged.path).catch(() => {});
        settle();
      }
    },
    async abort(): Promise<void> {
      await staged.discard();
      settle();
    },
  };
}
