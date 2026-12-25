// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// For anonymous uploads catbox answers 200 with the bare URL on success and an
// error string on failure. Uploads go through https.request, not fetch: catbox
// stalls on chunked transfer-encoding and undici fails intermittently against it.

import { buildMultipart, postBuffer, postMultipart } from './multipart.js';
import type { StreamPart } from './multipart.js';
import { USER_AGENT } from '../../utils/userAgent.js';
import type { UploadSource } from './source.js';
import type { ConfigField, DriverCapabilities, UploadMeta, UploadResult } from './types.js';
import { capText } from '../../utils/capText.js';

const ENDPOINT = 'https://catbox.moe/user/api.php';
const TIMEOUT_MS = 60_000;

export const driver = 'catbox';
export const label = 'catbox.moe';
export const capabilities: DriverCapabilities = {
  creatable: true,
  storesRemotely: true,
  // Only userhash uploads can be deleted; upload() returns a ref for those alone.
  supportsDelete: true,
  mintsKeys: false,
  acceptsContentClasses: ['image', 'text', 'media'],
};
export const configSchema: ConfigField[] = [
  {
    key: 'userhash',
    label: 'Catbox userhash',
    type: 'secret',
    required: false,
    default: '',
    description:
      'Optional catbox.moe account hash. Uploads made with a userhash can be ' +
      'managed from your catbox account; without one they are anonymous.',
  },
];

export async function upload(
  source: UploadSource,
  { filename, mime, onProgress }: UploadMeta,
  config: { userhash?: string } = {},
): Promise<UploadResult> {
  const parts: StreamPart[] = [{ name: 'reqtype', value: 'fileupload' }];
  if (config.userhash) parts.push({ name: 'userhash', value: config.userhash });
  parts.push({
    name: 'fileToUpload',
    filename,
    contentType: mime,
    source,
  });

  let resp;
  try {
    resp = await postMultipart(ENDPOINT, parts, {
      headers: {
        'User-Agent': USER_AGENT,
        Accept: '*/*',
      },
      timeoutMs: TIMEOUT_MS,
      onProgress,
    });
  } catch (cause) {
    const c = cause as NodeJS.ErrnoException; // eslint-disable-line @typescript-eslint/no-explicit-any
    const detail = c.code || c.message || 'unknown error';
    const err = Object.assign(new Error(`catbox upload failed: ${detail}`), {
      code: 'PROVIDER_ERROR',
      cause,
    });
    throw err;
  }

  const text = (resp.text || '').trim();
  if (resp.status < 200 || resp.status >= 300) {
    throw Object.assign(new Error(`catbox upload failed: ${resp.status} ${capText(text, 200)}`), {
      code: 'PROVIDER_ERROR',
    });
  }
  if (!/^https?:\/\//.test(text)) {
    throw Object.assign(new Error(`catbox refused upload: ${capText(text, 200)}`), {
      code: 'PROVIDER_ERROR',
    });
  }
  // catbox's deletefiles API addresses files by served filename.
  const name = config.userhash ? text.split('/').pop() : undefined;
  return { url: text, ...(name ? { ref: name } : {}) };
}

export function canDeleteWith(config: Record<string, string>): boolean {
  return Boolean(config.userhash);
}

const FILE_BASE = 'https://files.catbox.moe';

/** catbox answers 200 with plain text either way. "Doesn't exist" covers both
 *  a deleted file and one the current userhash does not own, so the public URL
 *  is probed: only a file that is gone counts as deleted. */
async function deleteFile(ref: string, config: { userhash?: string } = {}): Promise<void> {
  if (!config.userhash) {
    throw Object.assign(new Error('catbox delete requires the uploader’s userhash'), {
      code: 'PROVIDER_CONFIG',
    });
  }
  const { body, contentType } = buildMultipart([
    { name: 'reqtype', value: 'deletefiles' },
    { name: 'userhash', value: config.userhash },
    { name: 'files', value: ref },
  ]);

  let resp;
  try {
    resp = await postBuffer(ENDPOINT, body, {
      headers: {
        'Content-Type': contentType,
        'User-Agent': USER_AGENT,
        Accept: '*/*',
      },
      timeoutMs: TIMEOUT_MS,
    });
  } catch (cause) {
    const c = cause as NodeJS.ErrnoException;
    const detail = c.code || c.message || 'unknown error';
    throw Object.assign(new Error(`catbox delete failed: ${detail}`), {
      code: 'PROVIDER_ERROR',
      cause,
    });
  }

  const text = (resp.text || '').trim();
  if (resp.status >= 200 && resp.status < 300 && /successful/i.test(text)) return;

  // GET, not HEAD: files.catbox.moe answers a HEAD for a missing file with 200
  // and content-length 0; only a GET gets the 404 (#1289).
  try {
    const probe = await fetch(`${FILE_BASE}/${encodeURIComponent(ref)}`, {
      method: 'GET',
      headers: { 'User-Agent': USER_AGENT, Range: 'bytes=0-0' },
      signal: AbortSignal.timeout(15_000),
    });
    await probe.body?.cancel().catch(() => {});
    if (probe.status === 404 || probe.status === 410) return;
  } catch {
    // A failed probe proves nothing; fall through to the error.
  }
  throw Object.assign(new Error(`catbox delete failed: ${capText(text, 200) || resp.status}`), {
    code: 'PROVIDER_ERROR',
  });
}

export { deleteFile as delete };
