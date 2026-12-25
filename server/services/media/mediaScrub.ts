// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Strips metadata from audio/video in place, without decoding or transcoding.
// Scrubbed here because a storage driver strips only after the bytes have left
// this machine; phone video carries GPS in `moov/udta`, the leak #516 closed
// for photos.
// Every edit is size-preserving, so chunk offsets (`stco`/`co64`) stay valid:
// boxes are retyped to `free` and zeroed, ID3v2 frames become padding.

import fs from 'node:fs';
import { MediaScrubError, ScrubFile, zeroRange } from './mediaScrubIo.js';
import { scrubEbml } from './mediaScrubEbml.js';
import { scrubFlacBlocks } from './mediaScrubFlac.js';
import { scrubOgg } from './mediaScrubOgg.js';
import { scrubWav } from './mediaScrubWav.js';

export { MediaScrubError };

// `udta` holds ©xyz GPS, ©mak/©mod device info and com.apple.quicktime.*;
// `meta` holds iTunes-style ilst; `uuid` holds XMP.
const NEUTRALIZE = new Set(['udta', 'meta', 'uuid']);

// `udta` hangs off `moov` and each `trak`; `meta` off `moov` or the top level.
const CONTAINERS = new Set(['moov', 'trak', 'mdia']);

// Header boxes with creation/modification timestamps; 0 is the spec's "unset".
const TIMESTAMPED = new Set(['mvhd', 'tkhd', 'mdhd']);

// Real files bottom out at moov → trak → mdia (depth 3).
const MAX_BOX_DEPTH = 8;

const FREE = Buffer.from('free');

/** Walks an ISO-BMFF box tree in [start, end). `mdat` is stepped over, never read. */
async function walkBoxes(
  fh: fs.promises.FileHandle,
  start: number,
  end: number,
  depth: number,
): Promise<void> {
  // Throws rather than returns: returning would leave a deeper `udta` unscrubbed.
  if (depth > MAX_BOX_DEPTH) {
    throw new MediaScrubError(`box nesting deeper than ${MAX_BOX_DEPTH} — refusing to guess`);
  }
  let pos = start;
  const header = Buffer.alloc(16);

  while (pos + 8 <= end) {
    const { bytesRead } = await fh.read(header, 0, 16, pos);
    if (bytesRead < 8) return;

    let size = header.readUInt32BE(0);
    const type = header.toString('latin1', 4, 8);
    let headerSize = 8;

    if (size === 1) {
      // A 64-bit largesize follows the type.
      if (bytesRead < 16) throw new MediaScrubError('truncated 64-bit box header');
      const large = header.readBigUInt64BE(8);
      if (large > BigInt(Number.MAX_SAFE_INTEGER)) throw new MediaScrubError('box too large');
      size = Number(large);
      headerSize = 16;
    } else if (size === 0) {
      // Size 0: the box extends to the end of the file.
      size = end - pos;
    }

    if (size < headerSize || pos + size > end) {
      throw new MediaScrubError(`malformed box "${type}" at offset ${pos}`);
    }

    if (NEUTRALIZE.has(type)) {
      await fh.write(FREE, 0, 4, pos + 4);
      await zeroRange(fh, pos + headerSize, pos + size);
    } else if (TIMESTAMPED.has(type)) {
      await zeroTimestamps(fh, pos + headerSize, pos + size, type);
    } else if (CONTAINERS.has(type)) {
      await walkBoxes(fh, pos + headerSize, pos + size, depth + 1);
    }

    pos += size;
  }
}

/** Zeroes creation_time and modification_time: 4 bytes each in a version-0 box,
 *  8 in version 1, directly after the version/flags word in all three types. */
async function zeroTimestamps(
  fh: fs.promises.FileHandle,
  payloadStart: number,
  payloadEnd: number,
  type: string,
): Promise<void> {
  const vf = Buffer.alloc(1);
  const { bytesRead } = await fh.read(vf, 0, 1, payloadStart);
  if (bytesRead < 1) throw new MediaScrubError(`truncated ${type}`);
  const version = vf[0];
  const width = version === 1 ? 8 : 4;
  const from = payloadStart + 4; // skip version(1) + flags(3)
  const to = from + width * 2; // creation_time + modification_time
  if (to > payloadEnd) throw new MediaScrubError(`truncated ${type} timestamps`);
  await zeroRange(fh, from, to);
}

/** ID3 tags on an MP3, or in front of a FLAC, which some taggers write. Returns
 *  the offset where the ID3v2 tag ends (0 when there is no tag). */
async function scrubId3(fh: fs.promises.FileHandle, size: number): Promise<number> {
  let audioStart = 0;
  // ID3v2 header: "ID3" ver(2) flags(1) size(4, synchsafe: 7 bits per byte).
  const head = Buffer.alloc(10);
  const { bytesRead } = await fh.read(head, 0, 10, 0);
  if (bytesRead === 10 && head.toString('latin1', 0, 3) === 'ID3') {
    const tagSize =
      ((head[6] & 0x7f) << 21) |
      ((head[7] & 0x7f) << 14) |
      ((head[8] & 0x7f) << 7) |
      (head[9] & 0x7f);
    const end = Math.min(10 + tagSize, size);
    // Zeros inside an ID3v2 tag are legal padding, so the declared size stays.
    if (end > 10) await zeroRange(fh, 10, end);
    // An ID3v2.4 footer (flag bit 4) is 10 bytes the declared size does not count.
    audioStart = Math.min(end + (head[5] & 0x10 ? 10 : 0), size);
  }

  // ID3v1 is the last 128 bytes, starting "TAG". The magic stays so a decoder
  // sees an empty tag rather than 128 bytes of audio.
  if (size >= 128) {
    const tail = Buffer.alloc(3);
    await fh.read(tail, 0, 3, size - 128);
    if (tail.toString('latin1') === 'TAG') {
      await zeroRange(fh, size - 128 + 3, size);
    }
  }
  return audioStart;
}

/** Throws MediaScrubError if the container does not parse. File length is unchanged. */
export async function scrubMediaFile(path: string, mime: string): Promise<void> {
  const fh = await fs.promises.open(path, 'r+');
  try {
    const { size } = await fh.stat();
    switch (mime) {
      case 'audio/mpeg':
        await scrubId3(fh, size);
        return;
      case 'audio/flac':
        return await scrubFlacBlocks(new ScrubFile(fh, size), await scrubId3(fh, size), size);
      case 'audio/wav':
        return await scrubWav(new ScrubFile(fh, size));
      case 'audio/ogg':
      case 'video/ogg':
        return await scrubOgg(new ScrubFile(fh, size));
      case 'video/webm':
      case 'video/matroska':
        return await scrubEbml(new ScrubFile(fh, size));
    }
    // Every other accepted type is ISO-BMFF (mp4, mov, m4v, m4a, 3gp, ...).
    await walkBoxes(fh, 0, size, 0);
  } catch (err) {
    if (err instanceof MediaScrubError) throw err;
    throw new MediaScrubError(`could not process this media file: ${(err as Error).message}`);
  } finally {
    await fh.close();
  }
}
