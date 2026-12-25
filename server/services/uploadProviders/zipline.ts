// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Zipline (https://github.com/diced/zipline), a self-hosted file host. The
// token goes raw in the `authorization` header, with no "Bearer" prefix.

import { USER_AGENT } from '../../utils/userAgent.js';
import { postMultipart, isOk, jsonBody } from './multipart.js';
import type { UploadSource } from './source.js';
import type { ConfigField, DriverCapabilities, UploadMeta, UploadResult } from './types.js';
import { capText } from '../../utils/capText.js';

export const driver = 'zipline';
export const label = 'Zipline';
export const capabilities: DriverCapabilities = {
  creatable: true,
  storesRemotely: true,
  supportsDelete: true,
  mintsKeys: false,
  acceptsContentClasses: ['image', 'text', 'media'],
  selfHostOnly: true,
};
export const configSchema: ConfigField[] = [
  {
    key: 'url',
    label: 'Zipline URL',
    type: 'string',
    required: true,
    default: '',
    description: 'Base URL of your Zipline instance (e.g. https://zipline.example.com).',
  },
  {
    key: 'token',
    label: 'Zipline token',
    type: 'secret',
    required: true,
    default: '',
    description:
      'Your Zipline user token — copy it from the Zipline dashboard. Sent as the authorization header.',
  },
];

/** `/u/<name>` serves an HTML viewer page; `/raw/<name>` serves the bytes (#589).
 *  Only a first path segment of `u` is rewritten; a `/u/` deeper in the path
 *  is left alone, and any other URL is returned untouched. */
export function toRawUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  const segments = parsed.pathname.split('/');
  if (segments[1] !== 'u') return url;
  segments[1] = 'raw';
  parsed.pathname = segments.join('/');
  return parsed.toString();
}

export async function upload(
  source: UploadSource,
  { filename, mime, onProgress }: UploadMeta,
  config: { url?: string; token?: string } = {},
): Promise<UploadResult> {
  if (!config.url) {
    throw Object.assign(new Error('zipline uploader requires a url'), { code: 'PROVIDER_CONFIG' });
  }
  if (!config.token) {
    throw Object.assign(new Error('zipline uploader requires a token'), {
      code: 'PROVIDER_CONFIG',
    });
  }

  const base = config.url.replace(/\/+$/, '');
  const resp = await postMultipart(
    `${base}/api/upload`,
    [{ name: 'file', filename, contentType: mime, source }],
    { headers: { authorization: config.token, 'User-Agent': USER_AGENT }, onProgress },
  );

  if (!isOk(resp)) {
    const text = capText(resp.text, 200);
    throw Object.assign(new Error(`zipline upload failed: ${resp.status} ${text}`), {
      code: resp.status === 401 || resp.status === 403 ? 'PROVIDER_AUTH' : 'PROVIDER_ERROR',
    });
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const body = jsonBody(resp) as any;
  const first = body?.files?.[0];
  // v4 returns `files` as objects with `url`, v3 as bare URL strings.
  const url = typeof first === 'string' ? first : first?.url;
  if (typeof url !== 'string' || !url) {
    throw Object.assign(new Error('zipline returned no url'), { code: 'PROVIDER_ERROR' });
  }
  // v3 returns no file id, so a v3 upload cannot be deleted.
  const ref = typeof first === 'object' && typeof first?.id === 'string' ? first.id : undefined;
  return { url: toRawUrl(url), ...(ref ? { ref } : {}) };
}

/** A 404 means the file is already gone and counts as success. */
async function deleteFile(
  ref: string,
  config: { url?: string; token?: string } = {},
): Promise<void> {
  if (!config.url || !config.token) {
    throw Object.assign(new Error('zipline uploader is missing its url or token'), {
      code: 'PROVIDER_CONFIG',
    });
  }
  const base = config.url.replace(/\/+$/, '');
  const resp = await fetch(`${base}/api/user/files/${encodeURIComponent(ref)}`, {
    method: 'DELETE',
    headers: { authorization: config.token, 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(60_000),
  });
  if (!resp.ok && resp.status !== 404) {
    const text = capText(await resp.text(), 200);
    throw Object.assign(new Error(`zipline delete failed: ${resp.status} ${text}`), {
      code: resp.status === 401 || resp.status === 403 ? 'PROVIDER_AUTH' : 'PROVIDER_ERROR',
    });
  }
}

export { deleteFile as delete };
