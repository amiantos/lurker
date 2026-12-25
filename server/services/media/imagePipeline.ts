// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import fs from 'node:fs';
import sharp, { type Metadata, type Sharp } from 'sharp';
import { canScrubInPlace, scrubMetadata } from './metadataScrub.js';

// The uploads browser (#547) shows ~180px tiles, 360 device pixels at 2x; 512 leaves
// headroom for 3x. Existing uploads keep the thumb they were made with: the originals
// live at the provider, so a thumb can't be regenerated.
const THUMB_SIZE = 512;

interface FormatInfo {
  mime: string;
  ext: string;
}

// Keyed by sharp's `format` name. The provider's filename extension follows the bytes,
// not what the client claimed.
const FORMAT_INFO: Record<string, FormatInfo> = {
  jpeg: { mime: 'image/jpeg', ext: 'jpg' },
  png: { mime: 'image/png', ext: 'png' },
  gif: { mime: 'image/gif', ext: 'gif' },
  webp: { mime: 'image/webp', ext: 'webp' },
  avif: { mime: 'image/avif', ext: 'avif' },
  heif: { mime: 'image/heif', ext: 'heic' },
  tiff: { mime: 'image/tiff', ext: 'tiff' },
  svg: { mime: 'image/svg+xml', ext: 'svg' },
};

// jpeg is for a client or upload host that can't handle webp (`uploads.image.format`, #560).
export type OutputFormat = 'webp' | 'jpeg';

export interface OptimizeResult {
  buffer: Buffer;
  mime: string;
  ext: string;
  width: number | null;
  height: number | null;
  byteSize: number;
  animated: boolean;
}

export function extensionFor(mime: string, fallback = 'bin'): string {
  const entry = Object.values(FORMAT_INFO).find((v) => v.mime === mime);
  return entry?.ext || fallback;
}

// libwebp and mozjpeg quality scales differ; one setting drives both.
function encode(pipeline: Sharp, format: OutputFormat, quality: number): Sharp {
  return format === 'jpeg' ? pipeline.jpeg({ quality, mozjpeg: true }) : pipeline.webp({ quality });
}

/** An image sharp could not read or could not decode. The route answers it 415. */
function unreadable(cause: unknown): Error & { code: string } {
  // Last line only: libvips lists every retried seek before the reason, and the user
  // sees this message.
  const detail = ((cause as Error)?.message || String(cause)).trim().split('\n').pop();
  const err = new Error(`unable to read image: ${detail}`) as Error & { code: string };
  err.code = 'UNSUPPORTED_FORMAT';
  return err;
}

/**
 * metadata() only reads the header; decoding fails in the pipeline (truncated file,
 * missing codec). Maps that to UNSUPPORTED_FORMAT instead of a 500.
 */
async function decoded<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (cause) {
    throw unreadable(cause);
  }
}

// Throws UNSUPPORTED_FORMAT for an image sharp can't read or Lurker doesn't take.
async function readImage(input: Buffer | string): Promise<{ meta: Metadata; fmt: FormatInfo }> {
  let meta: Metadata;
  try {
    meta = await sharp(input).metadata();
  } catch (cause) {
    throw unreadable(cause);
  }
  const fmt = meta.format ? FORMAT_INFO[meta.format] : undefined;
  if (!fmt) {
    const err = new Error(`unsupported image format: ${meta.format || 'unknown'}`) as Error & {
      code: string;
    };
    err.code = 'UNSUPPORTED_FORMAT';
    throw err;
  }
  return { meta, fmt };
}

// Animated images (pages > 1) are not resized, so they keep their animation; they are
// re-encoded only where no in-place scrubber exists.
export async function optimize(
  input: Buffer | string,
  {
    maxDim,
    quality,
    format = 'webp',
    rasterOnly = false,
  }: { maxDim: number; quality: number; format?: OutputFormat; rasterOnly?: boolean },
): Promise<OptimizeResult> {
  // Only the passthrough/scrub branches need the bytes in memory; the resize path
  // hands sharp the path.
  const readInput = async (): Promise<Buffer> =>
    typeof input === 'string' ? fs.promises.readFile(input) : input;

  const { meta, fmt } = await readImage(input);

  const animated = (meta.pages || 1) > 1;
  if (animated) {
    // Animated WebP/APNG can carry GPS EXIF: scrub in-container, without re-encoding.
    if (canScrubInPlace(meta.format)) {
      const scrubbed = scrubMetadata(await readInput(), meta.format);
      return {
        buffer: scrubbed,
        mime: fmt.mime,
        ext: fmt.ext,
        width: meta.width || null,
        height: meta.height || null,
        byteSize: scrubbed.length,
        animated: true,
      };
    }

    // No in-place scrubber for this container (multi-page TIFF, animated AVIF/HEIF):
    // re-encode to strip metadata rather than pass it through.
    try {
      const out = await sharp(input, { animated: true })
        .toFormat(meta.format)
        .toBuffer({ resolveWithObject: true });
      return {
        buffer: out.data,
        mime: fmt.mime,
        ext: fmt.ext,
        width: meta.width || null,
        height: meta.height || null,
        byteSize: out.data.length,
        animated: true,
      };
    } catch {
      // The codec can't re-encode animated: the static path below flattens to a
      // metadata-free first frame.
    }
  }

  // SVG passes through: rasterizing strips interactivity and inflates the size.
  if (meta.format === 'svg') {
    // Hosted serves uploads from the operator's CDN domain, where an SVG is stored XSS.
    // The route maps this to 415.
    if (rasterOnly) {
      const err = new Error('SVG uploads are not supported') as Error & { code: string };
      err.code = 'UNSUPPORTED_FORMAT';
      throw err;
    }
    const scrubbed = scrubMetadata(await readInput(), meta.format);
    return {
      buffer: scrubbed,
      mime: fmt.mime,
      ext: fmt.ext,
      width: meta.width || null,
      height: meta.height || null,
      byteSize: scrubbed.length,
      animated: false,
    };
  }

  const outFmt = FORMAT_INFO[format];
  const out = await decoded(() =>
    encode(
      sharp(input).rotate().resize({
        width: maxDim,
        height: maxDim,
        fit: 'inside',
        withoutEnlargement: true,
      }),
      format,
      quality,
    ).toBuffer({ resolveWithObject: true }),
  );

  return {
    buffer: out.data,
    mime: outFmt.mime,
    ext: outFmt.ext,
    width: out.info.width,
    height: out.info.height,
    byteSize: out.data.length,
    animated: false,
  };
}

export async function thumbnail(
  input: Buffer | string,
  { format = 'webp', quality = 80 }: { format?: OutputFormat; quality?: number } = {},
): Promise<Buffer> {
  // First frame only. Follows the full image's format: a jpeg thumbnail of a
  // transparent PNG gets a black background.
  return decoded(() =>
    encode(
      sharp(input, { animated: false })
        .rotate()
        .resize(THUMB_SIZE, THUMB_SIZE, { fit: 'cover', position: 'centre' }),
      format,
      quality,
    ).toBuffer(),
  );
}

// Avatars (#1189) are drawn at up to a few hundred device pixels on a 3x screen, and
// the upload is the only original.
const AVATAR_SIZE = 512;
// Matches lurker-previews' AVATAR_SIZE (server/avatar.ts): its animated budget counts
// frames × pixels, so a 512 px GIF falls to its first frame after ~76 frames, a 256 px
// one after ~305.
const ANIMATED_AVATAR_SIZE = 256;

// A still is cropped to its busiest region (sharp's attention strategy). An animated GIF
// or WebP is cropped about the centre: sharp has no strategy for a multi-page image.
// An SVG is rasterised: other clients draw an avatar as a bitmap.
export async function avatar(
  input: Buffer | string,
  { quality, format = 'webp' }: { quality: number; format?: OutputFormat },
): Promise<OptimizeResult> {
  const { meta, fmt } = await readImage(input);
  const width = meta.width || 0;
  const height = meta.pageHeight || meta.height || 0;
  const vector = meta.format === 'svg';
  // An SVG renders at 72 dpi: enough density for the short side to fill the square.
  const density = vector
    ? Math.min(2400, Math.max(72, (72 * AVATAR_SIZE) / Math.max(1, Math.min(width, height))))
    : undefined;
  const side = vector ? AVATAR_SIZE : Math.max(1, Math.min(AVATAR_SIZE, width, height));

  if ((meta.pages || 1) > 1 && (meta.format === 'gif' || meta.format === 'webp')) {
    const frameSide = Math.min(side, ANIMATED_AVATAR_SIZE);
    try {
      const out = await sharp(input, { animated: true })
        .resize(frameSide, frameSide, { fit: 'cover', position: 'centre' })
        .toFormat(meta.format, meta.format === 'webp' ? { quality } : {})
        .toBuffer();
      return {
        buffer: out,
        mime: fmt.mime,
        ext: fmt.ext,
        width: frameSide,
        height: frameSide,
        byteSize: out.length,
        animated: true,
      };
    } catch {
      // Flattened below, like a format with no animated encoder.
    }
  }

  const outFmt = FORMAT_INFO[format];
  // rotate() before the crop, so the square is cut with EXIF orientation applied.
  // `side` holds either way: rotation swaps the sides but not the short one.
  const out = await decoded(() =>
    encode(
      sharp(input, density ? { density } : {})
        .rotate()
        .resize(side, side, { fit: 'cover', position: 'attention' }),
      format,
      quality,
    ).toBuffer(),
  );
  return {
    buffer: out,
    mime: outFmt.mime,
    ext: outFmt.ext,
    width: side,
    height: side,
    byteSize: out.length,
    animated: false,
  };
}
