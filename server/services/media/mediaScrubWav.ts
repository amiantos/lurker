// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The WAV part of mediaScrub.ts (#553). A chunk is neutralized by retyping it to
// JUNK, RIFF's padding chunk, and zeroing it, so no length or offset changes.

import { MediaScrubError, type ScrubFile } from './mediaScrubIo.js';

// An allowlist of what a decoder needs: an unknown chunk is more likely a
// recorder's notes (`bext`, `iXML`, `LIST`) than something playback depends on,
// and keeping one can leak a location where blanking one costs at most a loop point.
const KEPT = new Set(['fmt ', 'fact', 'data']);

// Padding is zeroed too: an editor that shrank a tag in place can leave the old
// bytes in it.
const PADDING = new Set(['JUNK', 'junk', 'PAD ', 'FLLR']);

const JUNK = Buffer.from('JUNK');

export async function scrubWav(file: ScrubFile): Promise<void> {
  const riff = await file.peek(0, 12);
  if (
    riff.length < 12 ||
    riff.toString('latin1', 0, 4) !== 'RIFF' ||
    riff.toString('latin1', 8, 12) !== 'WAVE'
  ) {
    throw new MediaScrubError('not a WAV file');
  }

  let pos = 12;
  while (pos + 8 <= file.size) {
    const header = await file.peek(pos, 8);
    const id = header.toString('latin1', 0, 4);
    const length = header.readUInt32LE(4);
    const end = pos + 8 + length;

    if (end > file.size) {
      // A recorder that could not seek back writes a `data` length of 0xFFFFFFFF,
      // and a truncated recording looks the same: the samples run to end of file.
      if (id === 'data') return;
      throw new MediaScrubError(`malformed chunk "${id}" at offset ${pos}`);
    }

    // A non-seeking recorder may also write a length of 0, indistinguishable from an
    // empty `data` chunk. Walking on would read samples as chunk headers and blank them.
    if (id === 'data' && length === 0 && end < file.size) {
      throw new MediaScrubError('a WAV whose data chunk does not say how long it is');
    }

    if (!KEPT.has(id)) {
      if (!PADDING.has(id)) await file.write(JUNK, pos);
      // The pad byte after an odd-length chunk goes with it.
      await file.zero(pos + 8, Math.min(end + (length & 1), file.size));
    }

    pos = end + (length & 1);
  }
}
