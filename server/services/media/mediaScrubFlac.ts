// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The FLAC part of mediaScrub.ts (#553). A metadata block is neutralized by retyping
// it to PADDING and zeroing it, so nothing moves and the seek table's offsets hold.

import { MediaScrubError, type ScrubFile } from './mediaScrubIo.js';

const STREAMINFO = 0;
const PADDING = 1;
const SEEKTABLE = 3;

// An allowlist of what a decoder needs. PADDING is zeroed too: a tagger that shrank
// a tag can leave the old bytes in it.
const KEPT = new Set([STREAMINFO, SEEKTABLE]);

/**
 * Takes a range because a FLAC track in Matroska carries the same blocks as its
 * codec data (mediaScrubEbml.ts).
 */
export async function scrubFlacBlocks(file: ScrubFile, start: number, end: number): Promise<void> {
  const marker = await file.peek(start, 4);
  if (marker.toString('latin1') !== 'fLaC') throw new MediaScrubError('not a FLAC stream');

  let pos = start + 4;
  for (;;) {
    const header = await file.peek(pos, 4);
    if (header.length < 4) throw new MediaScrubError('truncated FLAC metadata');
    const last = (header[0] & 0x80) !== 0;
    const type = header[0] & 0x7f;
    const blockEnd = pos + 4 + header.readUIntBE(1, 3);
    if (type === 0x7f || blockEnd > end) {
      throw new MediaScrubError(`malformed FLAC metadata block at offset ${pos}`);
    }

    if (!KEPT.has(type)) {
      if (type !== PADDING) await file.write(Buffer.from([(last ? 0x80 : 0) | PADDING]), pos);
      await file.zero(pos + 4, blockEnd);
    }

    if (last) return;
    pos = blockEnd;
  }
}
