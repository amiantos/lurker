// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Public, unauthenticated route for files written by the `local` upload driver.
// The links are pasted into IRC, so the unguessable key is the only protection.
// Every security header is set in the handler: middleware ordering could drop one.
// nosniff backstops the text/plain fallback so a browser does not sniff and execute it.

import { Router } from 'express';
import type { Request, Response } from 'express';
import fs from 'fs';
import { fileTypeFromBuffer } from 'file-type';
import { isUtf8, trimPartialUtf8 } from '../utils/utf8.js';
import { resolveDiskPath } from '../services/uploadProviders/local.js';

const router = Router();

// The only key shape the `local` driver mints: {12 hex}.{ext}. Anything else is
// rejected before touching the filesystem, which rules out path traversal.
const KEY_RE = /^[0-9a-f]{12}\.[a-z0-9]{1,16}$/;

// MIME types safe to render inline. SVG/HTML/XML are excluded and download instead.
const INLINE_MIME = new Set<string>([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'audio/mpeg',
  'audio/ogg',
  'audio/wav',
  'audio/webm',
  'audio/flac',
  'video/mp4',
  'video/ogg',
  'video/webm',
  'video/quicktime',
  'video/x-m4v',
  'audio/x-m4a',
  'audio/mp4',
  // 3GPP: Samsung voice memos, ordinary AAC in an ISO-BMFF container.
  'video/3gpp',
  'video/3gpp2',
  // file-type reports Opus with its codec parameter, and Matroska under its IANA name.
  'audio/ogg; codecs=opus',
  'video/matroska',
]);

// file-type recommends >= 4100 bytes to recognize every supported signature.
const SNIFF_BYTES = 4100;

// Trimmed to the bytes read so a short file's zero padding never reaches the sniff.
async function sniffHead(fullPath: string): Promise<Buffer> {
  const fd = await fs.promises.open(fullPath, 'r');
  try {
    const buf = Buffer.alloc(SNIFF_BYTES);
    const { bytesRead } = await fd.read(buf, 0, SNIFF_BYTES, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fd.close();
  }
}

router.get('/:key', async (req: Request, res: Response) => {
  const key = String(req.params.key);
  if (!KEY_RE.test(key)) {
    res.status(404).json({ error: 'not found' });
    return;
  }

  let fullPath: string;
  try {
    fullPath = resolveDiskPath(key);
  } catch {
    res.status(404).json({ error: 'not found' });
    return;
  }

  // The served type comes from the file's own bytes, never a stored or claimed one.
  let head: Buffer;
  try {
    head = await sniffHead(fullPath);
  } catch {
    res.status(404).json({ error: 'not found' });
    return;
  }

  const ft = await fileTypeFromBuffer(head);
  let mime: string;
  let inline: boolean;
  if (ft && INLINE_MIME.has(ft.mime)) {
    mime = ft.mime;
    inline = true;
  } else if (ft) {
    mime = ft.mime;
    inline = false;
  } else if (isUtf8(trimPartialUtf8(head))) {
    // Markdown and JSON have no signature, and the key's extension is a claimed
    // type, so they are served as text/plain (#788).
    mime = 'text/plain; charset=utf-8';
    inline = true;
  } else {
    mime = 'application/octet-stream';
    inline = false;
  }

  // sendFile keeps a Content-Type that is already set, so the sniffed type wins.
  res.setHeader('Content-Type', mime);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // Chrome plays a top-level video inside a synthesized document bound by this
  // CSP, and `sandbox` gives it an opaque origin: it needs media-src 'self' and
  // a CORS wildcard to load its own source (#1271). `sandbox` stays: it keeps a
  // mis-sniffed body from running as a page. The wildcard is safe because every
  // file here is public by its key and takes no cookie.
  // The app-wide cors() already wrote credentialed headers. `*` with
  // Allow-Credentials is rejected by browsers, and the response no longer varies by Origin.
  res.setHeader('Content-Security-Policy', "default-src 'none'; media-src 'self'; sandbox");
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.removeHeader('Access-Control-Allow-Credentials');
  res.removeHeader('Vary');
  // The key is the download name: it already carries a safe extension.
  res.setHeader('Content-Disposition', inline ? 'inline' : `attachment; filename="${key}"`);

  res.sendFile(fullPath, { maxAge: '365d', immutable: true }, (err) => {
    if (err && !res.headersSent) res.status(404).json({ error: 'not found' });
  });
});

export default router;
