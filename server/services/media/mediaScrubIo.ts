// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// What the media scrubbers share: the error they refuse with, and a windowed file handle.

import type fs from 'node:fs';

/** An unparseable container; the route answers 415. No passthrough fallback: no
 *  re-encode follows to catch a miss, and a miss can leak a location. */
export class MediaScrubError extends Error {
  code = 'MEDIA_SCRUB_FAILED';
}

const ZERO_CHUNK = Buffer.alloc(64 * 1024);

/** Chunked, so a huge range is never held in memory. */
export async function zeroRange(
  fh: fs.promises.FileHandle,
  start: number,
  end: number,
): Promise<void> {
  let pos = start;
  while (pos < end) {
    const n = Math.min(ZERO_CHUNK.length, end - pos);
    await fh.write(ZERO_CHUNK, 0, n, pos);
    pos += n;
  }
}

// Ogg and unknown-size WebM clusters need a header read every few kilobytes; one
// syscall per header takes seconds on a large upload.
const WINDOW_BYTES = 64 * 1024;

/**
 * `peek` reads through a sliding window. Writes go through here too, so the window
 * never serves bytes a scrub has replaced.
 */
export class ScrubFile {
  readonly size: number;
  private readonly fh: fs.promises.FileHandle;
  private readonly window = Buffer.alloc(WINDOW_BYTES);
  private windowStart = 0;
  private windowLength = 0;

  constructor(fh: fs.promises.FileHandle, size: number) {
    this.fh = fh;
    this.size = size;
  }

  /**
   * Up to `length` bytes at `pos`, fewer only at end of file. The result is a view
   * into the window, overwritten by the next `peek`.
   */
  async peek(pos: number, length: number): Promise<Buffer> {
    if (length > WINDOW_BYTES) throw new MediaScrubError('header too large');
    const end = Math.min(pos + length, this.size);
    if (end <= pos) return this.window.subarray(0, 0);
    if (pos < this.windowStart || end > this.windowStart + this.windowLength) {
      const { bytesRead } = await this.fh.read(this.window, 0, WINDOW_BYTES, pos);
      this.windowStart = pos;
      this.windowLength = bytesRead;
    }
    const from = pos - this.windowStart;
    return this.window.subarray(from, Math.min(from + (end - pos), this.windowLength));
  }

  /** Exactly `length` bytes at `pos`, in a buffer the caller owns. */
  async read(pos: number, length: number): Promise<Buffer> {
    const out = Buffer.alloc(length);
    const { bytesRead } = await this.fh.read(out, 0, length, pos);
    if (bytesRead < length) throw new MediaScrubError('file ends inside a header');
    return out;
  }

  async write(bytes: Buffer, pos: number): Promise<void> {
    this.windowLength = 0;
    await this.fh.write(bytes, 0, bytes.length, pos);
  }

  async zero(start: number, end: number): Promise<void> {
    this.windowLength = 0;
    await zeroRange(this.fh, start, end);
  }
}

/**
 * Empties a Vorbis-style comment header (shared by Vorbis, Opus, Theora and Speex)
 * in place. The packet keeps its length: zeroed vendor and count lengths declare an
 * empty header and the rest is padding (RFC 7845 §5.2). `framing` sets the Vorbis
 * framing bit after the comments.
 */
export function blankCommentHeader(packet: Buffer, magic: Buffer, framing: boolean): void {
  const lengths = 8; // vendor_length + user_comment_list_length
  if (packet.length < magic.length + lengths + (framing ? 1 : 0)) {
    throw new MediaScrubError('comment header too short');
  }
  if (!packet.subarray(0, magic.length).equals(magic)) {
    throw new MediaScrubError('comment header not where the codec puts it');
  }
  packet.fill(0, magic.length);
  if (framing) packet[magic.length + lengths] = 1;
}
