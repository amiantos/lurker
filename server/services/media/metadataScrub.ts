// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Strips EXIF/XMP/GPS from images that skip the sharp re-encode (animated
// raster, SVG) by dropping container chunks, so frames stay byte-identical.
// Malformed input is returned unchanged: a missed scrub beats a corrupted upload.

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// Colour-management chunks (iCCP, sRGB, gAMA, cHRM) are kept: dropping them changes rendering.
const PNG_METADATA_CHUNKS = new Set(['tEXt', 'zTXt', 'iTXt', 'eXIf', 'tIME']);

// sharp format names. A passthrough of any other format must be stripped by re-encoding.
const SURGICAL_FORMATS = new Set(['webp', 'png', 'gif', 'svg']);

export function canScrubInPlace(format: string | undefined): boolean {
  return format !== undefined && SURGICAL_FORMATS.has(format);
}

export function scrubMetadata(buffer: Buffer, format: string | undefined): Buffer {
  try {
    switch (format) {
      case 'webp':
        return scrubWebp(buffer);
      case 'png': // also APNG
        return scrubPng(buffer);
      case 'gif':
        return scrubGif(buffer);
      case 'svg':
        return scrubSvg(buffer);
      default:
        return buffer;
    }
  } catch {
    return buffer;
  }
}

// 'RIFF' <uint32 LE size> 'WEBP', then chunks of FourCC <uint32 LE size> <payload>
// plus a pad byte when size is odd. The VP8X header flags announce the EXIF and
// XMP chunks, so they are cleared along with dropping the chunks.
function scrubWebp(buffer: Buffer): Buffer {
  if (buffer.length < 12) return buffer;
  if (buffer.toString('latin1', 0, 4) !== 'RIFF') return buffer;
  if (buffer.toString('latin1', 8, 12) !== 'WEBP') return buffer;

  const VP8X_EXIF_FLAG = 0x08;
  const VP8X_XMP_FLAG = 0x04;

  const kept: Buffer[] = [buffer.subarray(0, 12)];
  let changed = false;
  let offset = 12;

  while (offset + 8 <= buffer.length) {
    const fourcc = buffer.toString('latin1', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + size;
    if (dataEnd > buffer.length) return buffer;
    // Some encoders omit the pad byte on the final chunk.
    const next = Math.min(dataStart + size + (size % 2), buffer.length);

    if (fourcc === 'EXIF' || fourcc === 'XMP ') {
      changed = true;
    } else if (fourcc === 'VP8X' && size >= 1) {
      const flags = buffer[dataStart];
      const cleared = flags & ~(VP8X_EXIF_FLAG | VP8X_XMP_FLAG);
      if (cleared !== flags) {
        const chunk = Buffer.from(buffer.subarray(offset, next));
        chunk[8] = cleared; // first payload byte
        kept.push(chunk);
        changed = true;
      } else {
        kept.push(buffer.subarray(offset, next));
      }
    } else {
      kept.push(buffer.subarray(offset, next));
    }
    offset = next;
  }

  if (!changed) return buffer;
  const out = Buffer.concat(kept);
  out.writeUInt32LE(out.length - 8, 4); // RIFF payload size
  return out;
}

// 8-byte signature, then chunks of <uint32 BE length> <4-byte type> <payload>
// <uint32 BE CRC>. CRCs are per chunk, so dropping chunks needs no recomputing.
function scrubPng(buffer: Buffer): Buffer {
  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return buffer;

  const kept: Buffer[] = [buffer.subarray(0, 8)];
  let changed = false;
  let offset = 8;

  while (offset + 8 <= buffer.length) {
    const len = buffer.readUInt32BE(offset);
    const type = buffer.toString('latin1', offset + 4, offset + 8);
    const chunkEnd = offset + 12 + len;
    if (chunkEnd > buffer.length) return buffer;

    if (PNG_METADATA_CHUNKS.has(type)) {
      changed = true;
    } else {
      kept.push(buffer.subarray(offset, chunkEnd));
    }

    offset = chunkEnd;
    if (type === 'IEND') break; // trailing bytes are dropped
  }

  return changed ? Buffer.concat(kept) : buffer;
}

// GIF has no EXIF. Comment Extensions (0x21 0xFE) and the XMP Application
// Extension (0x21 0xFF, app-id "XMP DataXMP") are dropped. Every other extension
// is kept: NETSCAPE looping and graphic control carry animation and timing.
function scrubGif(buffer: Buffer): Buffer {
  if (buffer.length < 13) return buffer;
  const sig = buffer.toString('latin1', 0, 6);
  if (sig !== 'GIF87a' && sig !== 'GIF89a') return buffer;

  // Logical Screen Descriptor packed byte: Global Colour Table flag and size.
  const packed = buffer[10];
  const gctSize = (packed & 0x80) !== 0 ? 3 * (1 << ((packed & 0x07) + 1)) : 0;
  let p = 13 + gctSize;
  if (p > buffer.length) return buffer;

  // Returns the offset past the 0x00 terminator of a sub-block run, or -1 if truncated.
  const skipSubBlocks = (start: number): number => {
    let q = start;
    for (;;) {
      if (q >= buffer.length) return -1;
      const blockSize = buffer[q];
      if (blockSize === 0) return q + 1;
      q += 1 + blockSize;
    }
  };

  const kept: Buffer[] = [buffer.subarray(0, p)]; // header + LSD + GCT
  let changed = false;

  while (p < buffer.length) {
    const marker = buffer[p];

    if (marker === 0x3b) {
      // Trailer; bytes after it are dropped.
      kept.push(buffer.subarray(p, p + 1));
      p += 1;
      break;
    }

    if (marker === 0x2c) {
      // Image Descriptor: 10-byte header, optional Local Colour Table, LZW
      // min-code-size byte, then data sub-blocks.
      if (p + 10 > buffer.length) return buffer;
      const lpacked = buffer[p + 9];
      const lctSize = (lpacked & 0x80) !== 0 ? 3 * (1 << ((lpacked & 0x07) + 1)) : 0;
      const dataStart = p + 10 + lctSize + 1;
      const end = skipSubBlocks(dataStart);
      if (end < 0) return buffer;
      kept.push(buffer.subarray(p, end));
      p = end;
      continue;
    }

    if (marker === 0x21) {
      // Extension: 0x21 <label> then data sub-blocks.
      if (p + 2 > buffer.length) return buffer;
      const label = buffer[p + 1];
      const dataStart = p + 2;
      const end = skipSubBlocks(dataStart);
      if (end < 0) return buffer;

      const isComment = label === 0xfe;
      const isXmp =
        label === 0xff &&
        buffer[dataStart] === 0x0b &&
        buffer.toString('latin1', dataStart + 1, dataStart + 12) === 'XMP DataXMP';

      if (isComment || isXmp) {
        changed = true;
      } else {
        kept.push(buffer.subarray(p, end));
      }
      p = end;
      continue;
    }

    return buffer;
  }

  return changed ? Buffer.concat(kept) : buffer;
}

// Editors (Inkscape, Illustrator) put author and RDF metadata in <metadata>
// elements and XML comments.
function scrubSvg(buffer: Buffer): Buffer {
  const text = buffer.toString('utf8');
  const scrubbed = text
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(\w+:)?metadata\b[^>]*\/>/gi, '')
    .replace(/<(\w+:)?metadata\b[\s\S]*?<\/(\w+:)?metadata\s*>/gi, '');
  return scrubbed === text ? buffer : Buffer.from(scrubbed, 'utf8');
}
