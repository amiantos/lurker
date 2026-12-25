// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The filesystem backend. Bytes live under the data directory; losing them costs a re-fetch.

import fs from 'fs/promises';
import path from 'path';
import { cachedBytes, coldestCached, forget } from '../../db/previewCache.js';
import { openTempFile } from './tempFile.js';
import type { LocalCacheConfig } from './config.js';

/** Sharded by the key's first two hex characters: 256 directories instead of one flat one. */
export function objectPath(cfg: LocalCacheConfig, key: string): string {
  return path.join(cfg.dir, key.slice(0, 2), key);
}

/**
 * `missing` is ENOENT only. The caller forgets the index row on `missing`, so a
 * transient EMFILE or EACCES reported that way would orphan the file on disk.
 */
export type LocalRead = { kind: 'ok'; body: Buffer } | { kind: 'missing' } | { kind: 'error' };

export async function readLocal(cfg: LocalCacheConfig, key: string): Promise<LocalRead> {
  try {
    return { kind: 'ok', body: await fs.readFile(objectPath(cfg, key)) };
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'ENOENT'
      ? { kind: 'missing' }
      : { kind: 'error' };
  }
}

/**
 * Streamed to a temp file, not buffered: up to 8 MB per image, copied again at
 * concat, across `mediaPool`'s 24 slots would be ~384 MB of heap at peak.
 */
export interface LocalWriter {
  write(chunk: Buffer): void;
  /** Atomic: a reader sees the whole object or none of it. */
  commit(): Promise<boolean>;
  /** Idempotent. */
  abort(): Promise<void>;
}

export async function openLocalWrite(
  cfg: LocalCacheConfig,
  key: string,
): Promise<LocalWriter | null> {
  const target = objectPath(cfg, key);
  const staged = await openTempFile(path.dirname(target), key);
  if (!staged) return null;

  return {
    write(chunk: Buffer): void {
      staged.write(chunk);
    },
    async commit(): Promise<boolean> {
      if (!(await staged.close())) return false;
      try {
        // `rename` within a directory is atomic, so a concurrent read never sees a
        // prefix, which would be served as a truncated image.
        await fs.rename(staged.path, target);
        return true;
      } catch {
        await fs.unlink(staged.path).catch(() => {});
        return false;
      }
    },
    async abort(): Promise<void> {
      await staged.discard();
    },
  };
}

/**
 * True when the object is gone, ENOENT included. False for EACCES, EROFS or
 * EBUSY, so eviction does not forget rows for files it did not free.
 */
export async function removeLocal(cfg: LocalCacheConfig, key: string): Promise<boolean> {
  try {
    await fs.unlink(objectPath(cfg, key));
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'ENOENT';
  }
}

/**
 * Evicts coldest-first. Runs before the write it makes room for (`incoming` is
 * that write's size): after a successful store it would never run on a full disk.
 * Unlinks before forgetting, so no file is left that the index does not know.
 * Bounded per call because it runs on the byte path, where a reader is waiting.
 */
const EVICT_BATCH = 64;

export async function evictLocal(cfg: LocalCacheConfig, incoming = 0): Promise<number> {
  let total = cachedBytes('local') + incoming;
  if (total <= cfg.maxBytes) return 0;

  let freed = 0;
  for (const entry of coldestCached('local', EVICT_BATCH)) {
    // One unremovable file must not stop the pass.
    if (!(await removeLocal(cfg, entry.key))) continue;
    forget(entry.key);
    total -= entry.size;
    freed++;
    if (total <= cfg.maxBytes) break;
  }
  return freed;
}
