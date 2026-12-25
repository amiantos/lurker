// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// What an image's first bytes say it is; a Content-Type is only the origin's claim.
// Unchecked, an HTML body labelled image/png would be cached and served inline
// under this server's name. SVG has no signature and never matches.
// A gate: the stored Content-Type is not rewritten, so cached and uncached loads agree.
// Signatures rather than sharp, which throws on a truncated webp, gif or tiff.

/** AVIF's brand is the deepest signature, ending at byte 12. */
export const SIGNATURE_BYTES = 16;

const ASCII = (buf: Buffer, start: number, end: number): string =>
  buf.length >= end ? buf.toString('latin1', start, end) : '';

const starts = (buf: Buffer, bytes: number[]): boolean =>
  buf.length >= bytes.length && bytes.every((b, i) => buf[i] === b);

/** An allowlist of ISO base-media brands: the same ftyp container carries MP4 video. */
const IMAGE_BRANDS = new Map<string, string>([
  ['avif', 'image/avif'],
  ['avis', 'image/avif'],
  ['heic', 'image/heic'],
  ['heix', 'image/heic'],
  ['heim', 'image/heic'],
  ['heis', 'image/heic'],
  // The generic ISO brands are HEIF: the container without the HEVC codec claim.
  ['mif1', 'image/heif'],
  ['msf1', 'image/heif'],
]);

/** Null when no signature matches. Needs only the first `SIGNATURE_BYTES`. */
export function imageSignatureOf(head: Buffer): string | null {
  // APNG shares the signature.
  if (starts(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  // SOI plus the first marker byte.
  if (starts(head, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  const gif = ASCII(head, 0, 6);
  if (gif === 'GIF87a' || gif === 'GIF89a') return 'image/gif';
  // RIFF also carries WAV and AVI; the form type at byte 8 identifies WebP.
  if (ASCII(head, 0, 4) === 'RIFF' && ASCII(head, 8, 12) === 'WEBP') return 'image/webp';
  if (ASCII(head, 4, 8) === 'ftyp') {
    const brand = IMAGE_BRANDS.get(ASCII(head, 8, 12));
    if (brand) return brand;
  }
  if (ASCII(head, 0, 2) === 'BM') return 'image/bmp';
  if (starts(head, [0x49, 0x49, 0x2a, 0x00]) || starts(head, [0x4d, 0x4d, 0x00, 0x2a])) {
    return 'image/tiff';
  }
  if (starts(head, [0x00, 0x00, 0x01, 0x00])) return 'image/x-icon';
  return null;
}

/**
 * A WebP's canvas size from its header, or null when it is not one of the three WebP
 * forms. The avatar route uses it to refuse a small file with a full-size canvas
 * (lurker#1190): a 4096 px solid colour is 30 KB.
 */
export function webpCanvasSize(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 30 || ASCII(buf, 0, 4) !== 'RIFF' || ASCII(buf, 8, 12) !== 'WEBP') return null;
  switch (ASCII(buf, 12, 16)) {
    // Extended (alpha, animation): 24-bit width-1 and height-1 at 24 and 27.
    case 'VP8X':
      return { width: buf.readUIntLE(24, 3) + 1, height: buf.readUIntLE(27, 3) + 1 };
    // Lossy: a keyframe's start code, then 14-bit width and height.
    case 'VP8 ':
      if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return null;
      return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    // Lossless: a 0x2f signature, then 14-bit width-1 and height-1.
    case 'VP8L': {
      if (buf[20] !== 0x2f) return null;
      const bits = buf.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    default:
      return null;
  }
}
