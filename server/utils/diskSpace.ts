// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import fs from 'fs';

/** Free space a write must leave: DCC files and uploads usually share a disk
 *  with the database (#1125, #650). */
export const FREE_DISK_FLOOR_BYTES = 1024 * 1024 * 1024;

/** Fails open: if statfs can't be read, nothing is blocked. */
export function hasFreeSpaceFor(
  dir: string,
  bytes: number,
  marginBytes = FREE_DISK_FLOOR_BYTES,
): boolean {
  try {
    const st = fs.statfsSync(dir);
    return st.bavail * st.bsize >= bytes + marginBytes;
  } catch {
    return true;
  }
}
