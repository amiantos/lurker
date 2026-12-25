// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Fixtures are bytes sharp produces: hand-typed magic numbers would agree with a
// hand-written parser by construction. Formats sharp cannot emit use the
// smallest real headers of their kind.

import { describe, it, expect } from 'vitest';
import sharp from 'sharp';
import { imageSignatureOf, SIGNATURE_BYTES, webpCanvasSize } from './imageSignature.js';

const raw = (channels: 3 | 4 = 3) =>
  sharp({ create: { width: 8, height: 8, channels, background: { r: 1, g: 2, b: 3 } } });

describe('imageSignatureOf', () => {
  it('recognises what sharp encodes, from the first bytes alone', async () => {
    const made: Array<[string, Buffer]> = [
      ['image/png', await raw().png().toBuffer()],
      ['image/jpeg', await raw().jpeg().toBuffer()],
      ['image/gif', await raw().gif().toBuffer()],
      ['image/webp', await raw().webp().toBuffer()],
      ['image/webp', await raw(4).webp().toBuffer()], // VP8X (alpha), a different chunk
      ['image/avif', await raw().avif().toBuffer()],
      ['image/tiff', await raw().tiff().toBuffer()],
    ];
    for (const [want, buf] of made) {
      // Sliced to the header, which is all the caller keeps.
      const head = buf.subarray(0, SIGNATURE_BYTES);
      expect(`${want}: ${imageSignatureOf(head)}`).toBe(`${want}: ${want}`);
    }
  });

  it('refuses documents wearing an image content type', () => {
    // Each of these can be served as `Content-Type: image/png` by a hostile origin.
    const hostile: Array<[string, string]> = [
      ['html', '<!DOCTYPE html><html><script>alert(1)</script></html>'],
      ['bare script', '<script>alert(1)</script>'],
      // SVG has no signature, so it can never match.
      ['svg', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'],
      ['svg with xml prolog', '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>'],
      ['json', '{"not":"an image"}'],
      ['plain text', 'just some text, honestly'],
      ['empty', ''],
    ];
    for (const [label, body] of hostile) {
      const got = imageSignatureOf(Buffer.from(body, 'utf8').subarray(0, SIGNATURE_BYTES));
      expect(`${label}: ${got}`).toBe(`${label}: null`);
    }
  });

  it('distinguishes HEIF from HEIC rather than collapsing both', () => {
    // `mif1`/`msf1` are the generic ISO brands: the container without the HEVC
    // codec claim.
    const ftyp = (brand: string) =>
      Buffer.concat([
        Buffer.alloc(4),
        Buffer.from('ftyp', 'latin1'),
        Buffer.from(brand, 'latin1'),
        Buffer.alloc(4),
      ]);
    for (const [brand, want] of [
      ['heic', 'image/heic'],
      ['heix', 'image/heic'],
      ['mif1', 'image/heif'],
      ['msf1', 'image/heif'],
      ['avif', 'image/avif'],
      ['avis', 'image/avif'],
    ] as const) {
      expect(`${brand} -> ${imageSignatureOf(ftyp(brand))}`).toBe(`${brand} -> ${want}`);
    }
  });

  it('refuses a RIFF container that is not WebP, and an ftyp that is not an image', () => {
    // RIFF carries WAV and AVI too, and the ISO base-media `ftyp` box carries
    // MP4 video. Matching on the outer container alone would call both an image.
    const riffWav = Buffer.concat([
      Buffer.from('RIFF', 'latin1'),
      Buffer.alloc(4),
      Buffer.from('WAVE', 'latin1'),
      Buffer.alloc(4),
    ]);
    expect(imageSignatureOf(riffWav)).toBeNull();

    const mp4 = Buffer.concat([
      Buffer.alloc(4),
      Buffer.from('ftyp', 'latin1'),
      Buffer.from('isom', 'latin1'),
      Buffer.alloc(4),
    ]);
    expect(imageSignatureOf(mp4)).toBeNull();
  });

  it('does not match a truncated signature', () => {
    // The caller treats a match as permission to store.
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    expect(imageSignatureOf(png)).toBeNull();
    expect(imageSignatureOf(Buffer.alloc(0))).toBeNull();
  });

  it('reads a real ICO and BMP header', () => {
    // Not sharp-encodable; these are the fixed headers of each format.
    expect(imageSignatureOf(Buffer.from([0x00, 0x00, 0x01, 0x00, 0x01, 0x00]))).toBe(
      'image/x-icon',
    );
    expect(imageSignatureOf(Buffer.from('BM', 'latin1'))).toBe('image/bmp');
  });
});

describe('webpCanvasSize (lurker#1190)', () => {
  const base = () =>
    sharp({ create: { width: 300, height: 120, channels: 3, background: '#357' } });

  it('reads a lossy, a lossless and an extended WebP', async () => {
    expect(webpCanvasSize(await base().webp().toBuffer())).toEqual({ width: 300, height: 120 });
    expect(webpCanvasSize(await base().webp({ lossless: true }).toBuffer())).toEqual({
      width: 300,
      height: 120,
    });
    const alpha = await sharp({
      create: {
        width: 300,
        height: 120,
        channels: 4,
        background: { r: 0, g: 0, b: 0, alpha: 0.5 },
      },
    })
      .webp()
      .toBuffer();
    expect(webpCanvasSize(alpha)).toEqual({ width: 300, height: 120 });
  });

  it('reads an animated WebP', async () => {
    const raw = Buffer.alloc(40 * 30 * 3 * 4, 0x80);
    const anim = await sharp(raw, { raw: { width: 40, height: 90, channels: 4, pageHeight: 30 } })
      .webp()
      .toBuffer();
    expect(webpCanvasSize(anim)).toEqual({ width: 40, height: 30 });
  });

  it('is null for anything else', async () => {
    expect(webpCanvasSize(await base().png().toBuffer())).toBeNull();
    expect(webpCanvasSize(Buffer.from('RIFF\0\0\0\0WEBPnope'))).toBeNull();
  });
});
