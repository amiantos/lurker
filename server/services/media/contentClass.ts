// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Classifies an upload from its magic bytes. The client's claimed MIME only labels
// signature-less UTF-8 (text vs SVG, which text dialect, #788); trusting it for the
// class would route a geotagged JPEG around the EXIF scrub (#516).
// Every accepted format must have a metadata scrubber.

import { fileTypeFromFile } from 'file-type';
import fs from 'node:fs';
import {
  PLAIN_TEXT,
  TEXT_DIALECT_BY_MIME,
  dialectFromFilename,
} from '../../../shared/textDialects.js';
import { isFileUtf8 } from '../../utils/utf8.js';
import type { ContentClass } from '../uploadProviders/types.js';

export interface Classification {
  contentClass: ContentClass;
  /** Provisional for `image` (the pipeline re-derives it from the decoded image);
   *  final for `text`/`media`. */
  mime: string;
  /** Canonical, never the client's claim: a user's `.html` must not be served as one. */
  ext: string;
}

export class UnsupportedTypeError extends Error {
  code = 'UNSUPPORTED_TYPE';
}

/**
 * Not derivable from imagePipeline's FORMAT_INFO: file-type sniffs APNG as
 * `image/apng` (sharp: `png`) and iPhone photos as `image/heic` (sharp: `heif`).
 */
const IMAGE_SNIFF_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/apng',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/heic',
  'image/heif',
  'image/tiff',
]);

/**
 * Sniffed MIME → served extension. Only formats mediaScrub.ts can scrub: ISO-BMFF,
 * MP3 and, since #553, WebM/Matroska, Ogg, FLAC and WAV.
 * file-type labels ISO-BMFF by its major `ftyp` brand, so most audio-only MP4 files
 * sniff as `video/mp4`; an audio-only WebM is still `video/webm`. Ogg is labelled by its
 * first stream's codec, so an Ogg label does not mean the scrubber knows the codec.
 * Samsung's voice recorder writes `3gp4`-branded AAC named `.m4a`, hence the 3GPP entries.
 */
const MEDIA_MIMES = new Map<string, string>([
  ['video/mp4', 'mp4'],
  ['video/quicktime', 'mov'],
  ['video/x-m4v', 'm4v'],
  ['audio/x-m4a', 'm4a'],
  ['audio/mp4', 'm4a'],
  ['video/3gpp', '3gp'],
  ['video/3gpp2', '3g2'],
  ['audio/mpeg', 'mp3'],
  ['video/webm', 'webm'],
  ['video/matroska', 'mkv'],
  ['audio/ogg', 'ogg'],
  ['audio/ogg; codecs=opus', 'opus'],
  ['video/ogg', 'ogv'],
  ['audio/flac', 'flac'],
  ['audio/wav', 'wav'],
]);

/**
 * Sniffed MIME → the bare type recorded and handed to a driver. Drivers, the
 * uploads browser and the scrubber all match on bare types.
 */
const CANONICAL_MEDIA_MIME = new Map<string, string>([['audio/ogg; codecs=opus', 'audio/ogg']]);

/** For FILEHOST's Accept-Post. */
export function acceptedMimeRanges(): string[] {
  const dialects = [...TEXT_DIALECT_BY_MIME.keys()].filter((mime) => !mime.startsWith('text/'));
  const media = new Set([...MEDIA_MIMES.keys()].map((m) => CANONICAL_MEDIA_MIME.get(m) ?? m));
  return ['image/*', 'text/*', ...dialects, ...media];
}

export const ACCEPTED_SUMMARY =
  'images, text, and audio/video (mp4, mov, m4v, m4a, 3gp, 3g2, mp3, webm, mkv, ogg, opus, flac, wav)';

/**
 * Sniffed types that fall through to the text/SVG logic instead of a 415.
 * An SVG with an `<?xml ?>` prolog sniffs as `application/xml`. ISO 9660's whole
 * signature is `CD001` at byte 32769 (file-type 22.1+), which a text file can contain.
 */
const TEXTISH_SNIFF = new Set(['application/xml', 'text/xml', 'application/x-iso9660-image']);

/**
 * The Content-Type header to store. Without a charset Safari decodes text as
 * Latin-1 (#788). Not for the `dropper` driver, which matches an allowlist of bare
 * types. RFC 8259 defines no charset parameter for JSON.
 */
const STORED_CONTENT_TYPE = new Map<string, string>([
  ['text/plain', 'text/plain; charset=utf-8'],
  ['text/markdown', 'text/markdown; charset=utf-8'],
]);

export function storedContentType(mime: string): string {
  return STORED_CONTENT_TYPE.get(mime) ?? mime;
}

/** file-type throws End-Of-Stream on a file too short to finish a signature it
 *  started to recognize; that is treated as no signature. */
async function sniffType(path: string): Promise<{ mime: string; ext: string } | undefined> {
  try {
    return await fileTypeFromFile(path);
  } catch {
    return undefined;
  }
}

// file-type cannot see SVG. Unprobed, an SVG would classify as text and slip past
// hosted's SVG rejection as a .txt.
const SVG_PROBE_BYTES = 1024;

async function looksLikeSvg(path: string): Promise<boolean> {
  const fh = await fs.promises.open(path, 'r');
  try {
    const buf = Buffer.alloc(SVG_PROBE_BYTES);
    const { bytesRead } = await fh.read(buf, 0, SVG_PROBE_BYTES, 0);
    const head = buf.subarray(0, bytesRead).toString('utf8');
    return /<svg[\s>]/i.test(head);
  } finally {
    await fh.close();
  }
}

/**
 * Throws UnsupportedTypeError (→ 415) outside the accepted set. `claimedMime` and
 * `filename` are untrusted: the claim decides whether the SVG probe runs, both pick
 * the text dialect label, and neither widens what is accepted.
 */
export async function classifyUpload(
  path: string,
  claimedMime: string,
  filename = '',
): Promise<Classification> {
  const sniff = await sniffType(path);

  if (sniff) {
    if (IMAGE_SNIFF_MIMES.has(sniff.mime)) {
      return { contentClass: 'image', mime: sniff.mime, ext: sniff.ext };
    }

    const mediaExt = MEDIA_MIMES.get(sniff.mime);
    if (mediaExt) {
      const mime = CANONICAL_MEDIA_MIME.get(sniff.mime) ?? sniff.mime;
      return { contentClass: 'media', mime, ext: mediaExt };
    }

    if (!TEXTISH_SNIFF.has(sniff.mime)) {
      throw new UnsupportedTypeError(
        `${sniff.mime} files are not accepted — Lurker takes ${ACCEPTED_SUMMARY}`,
      );
    }
  }

  // The whole file must be valid UTF-8, not a window of it, or a text/plain claim
  // could carry arbitrary bytes through as a .txt.
  if (await isFileUtf8(path)) {
    // A text-dialect claim (the claim alone, not the filename) skips the SVG probe,
    // so SVG markup pasted into the composer (always text/plain) stays text.
    // Not a bypass: a real image sniffs above, and text misrouted to sharp fails to
    // decode and 415s.
    const claimed = TEXT_DIALECT_BY_MIME.get(claimedMime);
    if (!claimed && (await looksLikeSvg(path))) {
      return { contentClass: 'image', mime: 'image/svg+xml', ext: 'svg' };
    }
    // Filename before claim: a platform with no registered mime for `.md` claims
    // `text/plain`, itself a dialect, so claim-first would return `.txt`.
    const dialect = dialectFromFilename(filename) ?? claimed ?? PLAIN_TEXT;
    return { contentClass: 'text', mime: dialect.mime, ext: dialect.ext };
  }

  throw new UnsupportedTypeError(
    `this file type is not accepted — Lurker takes ${ACCEPTED_SUMMARY}`,
  );
}
