// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import {
  FileIcon,
  FileImageIcon,
  FileMusicIcon,
  FileTextIcon,
  FileVideoCameraIcon,
} from '@lucide/vue';
import {
  ACCEPTED_FILE_TYPES,
  hasUploaderChoice,
  iconForMime,
  isUploadableType,
} from './uploaders.js';

describe('hasUploaderChoice', () => {
  // With one locked uploader and personal uploaders off, the settings pane
  // listed the same destination twice (by name and as "Server default") and
  // asked the user to choose.
  it('is false on a hosted cell: one uploader, and you cannot add another', () => {
    expect(hasUploaderChoice(1, false)).toBe(false);
  });

  it('is true when you may add your own, even with a single uploader today', () => {
    expect(hasUploaderChoice(1, true)).toBe(true);
    expect(hasUploaderChoice(0, true)).toBe(true);
  });

  it('is true on a locked-down instance that offers several to pick between', () => {
    expect(hasUploaderChoice(3, false)).toBe(true);
  });
});

describe('iconForMime', () => {
  it('distinguishes the types a thumbnail-less row can be', () => {
    expect(iconForMime('video/mp4')).toBe(FileVideoCameraIcon);
    expect(iconForMime('audio/mpeg')).toBe(FileMusicIcon);
    expect(iconForMime('text/plain')).toBe(FileTextIcon);
    expect(iconForMime('image/png')).toBe(FileImageIcon);
    expect(iconForMime(null)).toBe(FileIcon);
  });

  // JSON is text that IANA files under `application/`, so a prefix test gives
  // it the generic glyph (#788).
  it('gives the text glyph to every dialect the uploader can produce', () => {
    expect(iconForMime('text/markdown')).toBe(FileTextIcon);
    expect(iconForMime('application/json')).toBe(FileTextIcon);
    // Not a blanket application/ pass: a PDF keeps the generic glyph.
    expect(iconForMime('application/pdf')).toBe(FileIcon);
  });
});

describe('isUploadableType', () => {
  // Looser than the server's accepted set: the gate only ignores obvious
  // non-uploads, and the server's 415 names the real reason.
  it('lets media through for the server to judge', () => {
    expect(isUploadableType('video/x-msvideo')).toBe(true); // the server 415s it
    expect(isUploadableType('image/png')).toBe(true);
    expect(isUploadableType('text/plain')).toBe(true);
    expect(isUploadableType('application/pdf')).toBe(false);
  });

  // A dropped `.md` was silently ignored: no upload, no error (#788).
  it('accepts the text dialects a file drop can carry', () => {
    expect(isUploadableType('text/markdown')).toBe(true);
    expect(isUploadableType('application/json')).toBe(true);
    // Any text/*: the server takes signature-less UTF-8 under any name.
    expect(isUploadableType('text/x-python')).toBe(true);
  });

  // On a platform that registers no mime for `.md`, a dragged file was ignored
  // while picking it worked, so the server's filename fallback never saw it
  // (#808).
  it('accepts a dialect by extension when the platform reports no mime', () => {
    for (const mime of ['', 'application/octet-stream']) {
      expect(isUploadableType(mime, 'README.md')).toBe(true);
      expect(isUploadableType(mime, 'notes.MARKDOWN')).toBe(true);
      expect(isUploadableType(mime, 'data.json')).toBe(true);
      expect(isUploadableType(mime, 'log.txt')).toBe(true);
    }
  });

  it('still ignores an unknown type that is not a dialect', () => {
    for (const name of ['installer.dmg', 'archive.tar.gz', 'no-extension', 'x.exe']) {
      expect(isUploadableType('', name)).toBe(false);
      expect(isUploadableType('application/octet-stream', name)).toBe(false);
    }
  });

  it('does not let an extension override a mime we refuse', () => {
    expect(isUploadableType('application/pdf', 'notes.md')).toBe(false);
    expect(isUploadableType('application/zip', 'data.json')).toBe(false);
  });

  it('offers the dialects in the file picker, by mime AND by extension', () => {
    // macOS greys out anything the accept attribute does not match, with no
    // "All Files" escape, and platforms disagree on the mime of a `.md`.
    for (const token of ['text/markdown', 'application/json', '.md', '.json']) {
      expect(ACCEPTED_FILE_TYPES.split(',')).toContain(token);
    }
  });
});
