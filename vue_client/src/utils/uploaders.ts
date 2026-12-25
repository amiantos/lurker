// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import {
  FileIcon,
  FileImageIcon,
  FileMusicIcon,
  FileTextIcon,
  FileVideoCameraIcon,
} from '@lucide/vue';
import type { LucideIcon } from '@lucide/vue';
import { hasTextDialectExtension } from '../../../shared/textDialects.js';

// Shapes for the uploader-management UI (#514), projected by the server from each
// driver's `configSchema`. A secret's value never reaches the client: `secretsSet`
// reports set-or-not.

export interface UploaderConfigField {
  key: string;
  label: string;
  type: 'string' | 'secret';
  required: boolean;
  default?: string;
  description: string;
}

export interface UploaderDriver {
  driver: string;
  label: string;
  configSchema: UploaderConfigField[];
  // False for a driver whose rows can be edited but not created (e.g. `hoarder`).
  creatable: boolean;
}

export interface UploaderDraft {
  driver: string;
  label: string;
  values: Record<string, string>;
}

export interface Uploader {
  id: number;
  driver: string;
  label: string;
  scope: 'user' | 'instance';
  enabled: boolean;
  editable: boolean;
  // Present only on rows the caller may edit.
  config?: Record<string, string>;
  secretsSet?: Record<string, boolean>;
}

export interface AdminUploader extends Omit<Uploader, 'editable'> {
  config: Record<string, string>;
  secretsSet: Record<string, boolean>;
  offeredToUsers: boolean;
  locked: boolean;
  isDefault: boolean;
  // Seeded at boot (x0 / catbox / local disk): can be disabled, not deleted.
  builtIn: boolean;
}

export function emptyValues(driver: UploaderDriver): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of driver.configSchema) out[f.key] = f.default ?? '';
  return out;
}

/** Secrets seed empty: an empty secret on submit keeps the stored one. */
export function valuesFrom(
  driver: UploaderDriver,
  config: Record<string, string> = {},
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of driver.configSchema) {
    out[f.key] = f.type === 'secret' ? '' : (config[f.key] ?? f.default ?? '');
  }
  return out;
}

export function missingRequired(
  driver: UploaderDriver,
  values: Record<string, string>,
  secretsSet: Record<string, boolean> = {},
): boolean {
  return driver.configSchema.some((f) => {
    if (!f.required) return false;
    if (f.type === 'secret' && secretsSet[f.key]) return false;
    return !String(values[f.key] ?? '').trim();
  });
}

// The file picker's `accept` attribute only; drop and paste use the looser
// isUploadableType(). Every accepted MIME needs its extensions listed too: browsers
// disagree on an .m4a's type (audio/x-m4a vs audio/mp4) and macOS greys out
// whatever the attribute does not match, with no "All Files" escape.
export const ACCEPTED_FILE_TYPES = [
  'image/*',
  'text/plain',
  'text/markdown',
  'application/json',
  '.txt',
  '.md',
  '.markdown',
  '.json',
  'video/mp4',
  'video/quicktime',
  'video/x-m4v',
  'video/3gpp',
  'video/3gpp2',
  'audio/mpeg',
  'audio/mp4',
  'audio/x-m4a',
  'video/webm',
  'video/x-matroska',
  'video/ogg',
  'audio/webm',
  'audio/ogg',
  'audio/opus',
  'audio/flac',
  'audio/x-flac',
  'audio/wav',
  'audio/x-wav',
  '.mp4',
  '.mov',
  '.m4v',
  '.m4a',
  '.m4b',
  '.f4a',
  '.f4b',
  '.3gp',
  '.3g2',
  '.mp3',
  '.webm',
  '.mkv',
  '.mka',
  '.ogg',
  '.oga',
  '.ogv',
  '.opus',
  '.spx',
  '.flac',
  '.wav',
].join(',');

// For the `capture` input that opens a phone's camera (desktop browsers ignore
// `capture`). Must stay a subset of ACCEPTED_FILE_TYPES or the upload route
// rejects the recording: iOS records QuickTime `.mov`, Android `.mp4`.
export const CAMERA_CAPTURE_TYPES = [
  'image/*',
  'video/mp4',
  'video/quicktime',
  '.mp4',
  '.mov',
].join(',');

// Looser than ACCEPTED_FILE_TYPES: the drop/paste gate only ignores what is plainly
// not an upload. The server enforces the type, and its 415 names the problem.
export function isUploadableType(mime: string, filename = ''): boolean {
  if (
    mime.startsWith('image/') ||
    mime.startsWith('audio/') ||
    mime.startsWith('video/') ||
    // Any text/* dialect; JSON is named because IANA files it outside `text/` (#788).
    mime.startsWith('text/') ||
    mime === 'application/json'
  ) {
    return true;
  }

  // Windows registers no mime for `.md`, so a dragged README arrives as `''` or
  // `application/octet-stream` and the filename is the only signal. Limited to the
  // text dialect extensions so a stray `.dmg` still does nothing.
  if (!mime || mime === 'application/octet-stream') return hasTextDialectExtension(filename);
  return false;
}

/**
 * The first uploadable file in a paste, or null. The `kind` check keeps pasted
 * rich text from becoming an upload. The file is read before the type gate
 * because the gate needs its name (#788).
 */
export function pastedUploadFile(e: ClipboardEvent): File | null {
  for (const item of e.clipboardData?.items ?? []) {
    if (!item || item.kind !== 'file') continue;
    const file = item.getAsFile();
    if (file && isUploadableType(file.type, file.name)) return file;
  }
  return null;
}

export function iconForMime(mime: string | null | undefined): LucideIcon {
  const m = mime || '';
  if (m.startsWith('video/')) return FileVideoCameraIcon;
  if (m.startsWith('audio/')) return FileMusicIcon;
  if (m.startsWith('image/')) return FileImageIcon;
  if (m.startsWith('text/') || m === 'application/json') return FileTextIcon;
  return FileIcon;
}

/**
 * False only for a single destination that cannot be added to (the hosted cell),
 * where a picker would offer the same uploader twice.
 */
export function hasUploaderChoice(uploaderCount: number, allowUserDefined: boolean): boolean {
  return allowUserDefined || uploaderCount > 1;
}
