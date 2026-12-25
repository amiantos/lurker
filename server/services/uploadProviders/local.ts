// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Writes upload bytes to the server's own disk; routes/localUploads.ts serves them
// and is the security boundary (sniff, disposition, headers). Self-host only.

import fs from 'fs';
import path from 'path';
import { resolveDataDir } from '../../utils/dataDir.js';
import { buildObjectKey, randomId } from './objectKey.js';
import { moveTo, sizeOf, type UploadSource } from './source.js';
import type { ConfigField, DriverCapabilities, UploadMeta, UploadResult } from './types.js';

export const driver = 'local';
export const label = 'Local disk';

export const capabilities: DriverCapabilities = {
  storesRemotely: false,
  supportsDelete: true,
  mintsKeys: true,
  acceptsContentClasses: ['image', 'text', 'media'],
  selfHostOnly: true,
};

export const configSchema: ConfigField[] = [
  {
    key: 'public_base_url',
    label: 'Public base URL',
    type: 'string',
    required: false,
    default: '',
    description:
      'Serve upload links from another host, e.g. https://files.example.com. Your reverse proxy must pass /uploads/ on that host to Lurker. Blank = this server’s own address.',
  },
];

const BAD_PUBLIC_BASE =
  'Public base URL must be an https address with nothing after the host, e.g. https://files.example.com';

/** The public_base_url origin, '' when unset, null when unusable. https only: an
 *  http link would be mixed content in the web client. The link is built from the
 *  parsed origin, never the typed text. href is compared because it keeps what the
 *  parsed fields drop (a bare `?` or `#`). */
function publicBase(value: string | undefined): string | null {
  const raw = (value || '').trim();
  if (!raw) return '';
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  return url.protocol === 'https:' && url.href === `${url.origin}/` ? url.origin : null;
}

export function validateConfig(values: Record<string, string>): string | null {
  return publicBase(values.public_base_url) === null ? BAD_PUBLIC_BASE : null;
}

/** Shared with the serving route, so the key alone locates a file. */
export function resolveStorageDir(): string {
  const fromEnv = (process.env.LOCAL_UPLOADS_DIR || '').trim();
  return fromEnv ? path.resolve(fromEnv) : path.join(resolveDataDir(), 'uploads');
}

/** Refuses a key that would escape the storage root. Files are sharded into 256
 *  subdirs by the key's first two chars so no directory holds every upload.
 *  Callers regex-validate the key; the containment check is defense in depth. */
export function resolveDiskPath(key: string, storageDir = resolveStorageDir()): string {
  const root = path.resolve(storageDir);
  const full = path.resolve(root, key.slice(0, 2), key);
  if (!full.startsWith(root + path.sep)) {
    throw Object.assign(new Error('unsafe upload key'), { code: 'PROVIDER_ERROR' });
  }
  return full;
}

export async function upload(
  source: UploadSource,
  { filename }: UploadMeta,
  config: Record<string, string>,
): Promise<UploadResult> {
  // validateConfig refuses a bad value on save; this catches a row written another way.
  const base = publicBase(config.public_base_url);
  if (base === null) {
    throw Object.assign(new Error(BAD_PUBLIC_BASE), { code: 'PROVIDER_ERROR' });
  }
  const storageDir = resolveStorageDir();
  // buildObjectKey re-sanitizes the extension, so a hostile filename can't escape the key.
  const ext = filename.split('.').pop() || 'bin';
  const key = buildObjectKey({ ext });
  const full = resolveDiskPath(key, storageDir);
  const bytes = sizeOf(source);
  await fs.promises.mkdir(path.dirname(full), { recursive: true });
  // Temp sibling then rename, so a crash mid-write never leaves a partial file at the
  // served key.
  const tmp = `${full}.tmp-${randomId()}`;
  try {
    await moveTo(source, tmp);
    await fs.promises.rename(tmp, full);
  } catch (err) {
    await fs.promises.unlink(tmp).catch(() => {});
    throw Object.assign(new Error(`local write failed: ${(err as Error).message}`), {
      code: 'PROVIDER_ERROR',
    });
  }
  return { url: `${base}/uploads/${key}`, ref: key, bytes };
}

async function del(ref: string, _config: Record<string, string>): Promise<void> {
  const full = resolveDiskPath(ref);
  try {
    await fs.promises.unlink(full);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

export { del as delete };
