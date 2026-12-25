// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The one "is this text" test, shared by serving (routes/localUploads.ts, first
// ~4 KB only) and upload classification (services/media/contentClass.ts).

import fs from 'node:fs';

/** Drops a trailing incomplete UTF-8 sequence, so a read window that splits a
 *  character is not misjudged as binary. */
export function trimPartialUtf8(buf: Buffer): Buffer {
  for (let i = 1; i <= 3 && buf.length - i >= 0; i++) {
    const b = buf[buf.length - i];
    if ((b & 0xc0) === 0x80) continue;
    const seqLen = b < 0x80 ? 1 : b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
    return i < seqLen ? buf.subarray(0, buf.length - i) : buf;
  }
  return buf;
}

export function isUtf8(buf: Buffer): boolean {
  if (buf.length === 0) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return true;
  } catch {
    return false;
  }
}

/**
 * Checks the whole file, not a window: a text/plain claim must not smuggle
 * binary past the accepted-type policy. Streamed to keep large files off the
 * heap (#543). An empty file is not text.
 */
export async function isFileUtf8(path: string): Promise<boolean> {
  let carry = Buffer.alloc(0);
  let sawAnything = false;

  for await (const chunk of fs.createReadStream(path, { highWaterMark: 64 * 1024 })) {
    sawAnything = true;
    const buf: Buffer =
      carry.length > 0 ? Buffer.concat([carry, chunk as Buffer]) : (chunk as Buffer);
    const complete = trimPartialUtf8(buf);
    if (complete.length > 0 && !isUtf8(complete)) return false;
    carry = Buffer.from(buf.subarray(complete.length));
    // A valid carry is 1-3 bytes; longer means no lead byte was found.
    if (carry.length > 3) return false;
  }

  if (!sawAnything) return false;
  // A leftover carry means the file ends mid-sequence.
  return carry.length === 0;
}
