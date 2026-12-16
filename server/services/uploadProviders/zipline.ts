// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Zipline driver — self-hosted ShareX-style file host
// (https://github.com/diced/zipline). Authenticates with the user's Zipline
// token sent RAW in the `authorization` header (no "Bearer" prefix — Zipline's
// userMiddleware passes the header value straight to its token decryptor).
// The v4 upload route responds `{ files: [{ id, name, type, url, … }] }`;
// v3 instances respond `{ files: ["https://…"] }` — both shapes are accepted
// since the difference is one line and v3 servers are still common.

import { USER_AGENT } from '../../utils/userAgent.js';
import { postMultipart, isOk, jsonBody } from './multipart.js';
import type { UploadSource } from './source.js';
import type { ConfigField, DriverCapabilities, UploadMeta, UploadResult } from './types.js';
import { capText } from '../../utils/capText.js';

export const driver = 'zipline';
export const label = 'Zipline';
export const capabilities: DriverCapabilities = {
  creatable: true,
  expirationOptions: [
    ['1h', '1 hour'],
    ['6h', '6 hours'],
    ['12h', '12 hours'],
    ['24h', '24 hours'],
    ['3d', '3 days'],
    ['7d', '7 days'],
    ['14d', '14 days'],
    ['30d', '30 days'],
    ['90d', '90 days'],
    ['365d', '365 days'],
  ],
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
  {
    key: 'linkDomains',
    label: 'Link domains',
    type: 'string',
    required: false,
    default: '',
    description:
      'Comma-separated hostnames configured in Zipline, e.g. files.example.com, images.example.com. The first is the default. Leave blank to use Zipline’s default.',
  },
  {
    key: 'expiration',
    label: 'Default file expiration',
    type: 'string',
    required: false,
    default: '',
    description:
      'How long Zipline keeps new uploads. Use minutes (30m), hours (12h), days (7d) or weeks (2w). Leave blank for the server default. Zipline’s maximum still applies.',
  },
];

export function linkDomains({ linkDomains = '' }: { linkDomains?: string }): string[] {
  return [
    ...new Set(
      linkDomains
        .split(',')
        .map((domain) => domain.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
}

// A saved uploader needs a duration relative to each upload. An absolute date
// would eventually be in the past for every new file.
export function validateConfig(values: Record<string, string>): string | null {
  const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  for (const domain of linkDomains(values)) {
    if (domain.length > 253 || !domain.split('.').every((part) => label.test(part))) {
      return 'Link domains must be hostnames without a scheme, port or path.';
    }
  }
  const expiration = values.expiration?.trim();
  if (expiration && !/^[1-9]\d*[mhdw]$/.test(expiration)) {
    return 'File expiration must be a positive duration such as 30m, 12h, 7d or 2w.';
  }
  return null;
}

/** Rewrite Zipline's `/u/<name>` view URL to the `/raw/<name>` byte URL (#589).
 *
 *  `/u/` serves an HTML viewer page wrapping the file, which is wrong wherever
 *  the link is treated as the file itself: Lurker's media viewer classifies by
 *  extension, so a `/u/notes.txt` link opens the text pane and renders Zipline's
 *  HTML at the reader. `/raw/` serves the bytes for every content type, so the
 *  rewrite is unconditional rather than text-only — images and video resolve
 *  identically either way.
 *
 *  Anchored to the first path segment: a blind replace would mangle a Zipline
 *  hosted under a `/u/` subdirectory, or any hostname containing `/u/`. A URL
 *  that doesn't have the expected shape (custom route, unparseable) is returned
 *  untouched — a working view link beats a broken raw one. */
export function toRawUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  const segments = parsed.pathname.split('/');
  // ['', 'u', 'name'] — leading empty from the root slash.
  if (segments[1] !== 'u') return url;
  segments[1] = 'raw';
  parsed.pathname = segments.join('/');
  return parsed.toString();
}

export async function upload(
  source: UploadSource,
  { filename, mime, onProgress }: UploadMeta,
  config: { url?: string; token?: string; expiration?: string; linkDomains?: string } = {},
): Promise<UploadResult> {
  if (!config.url) {
    throw Object.assign(new Error('zipline uploader requires a url'), { code: 'PROVIDER_CONFIG' });
  }
  if (!config.token) {
    throw Object.assign(new Error('zipline uploader requires a token'), {
      code: 'PROVIDER_CONFIG',
    });
  }

  const expiration = config.expiration?.trim() ?? '';
  const error = validateConfig({ expiration, linkDomains: config.linkDomains ?? '' });
  if (error) throw Object.assign(new Error(error), { code: 'PROVIDER_CONFIG' });
  const headers: Record<string, string> = { authorization: config.token, 'User-Agent': USER_AGENT };
  if (expiration) headers['X-Zipline-Deletes-At'] = expiration;

  // Zipline picks randomly from a comma-separated header. Send just the chosen name.
  const [domain] = linkDomains(config);
  if (domain) headers['X-Zipline-Domain'] = domain;
  const base = config.url.replace(/\/+$/, '');
  const resp = await postMultipart(
    `${base}/api/upload`,
    [{ name: 'file', filename, contentType: mime, source }],
    { headers, onProgress },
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
  // v4: files is an array of objects with `url`; v3: an array of URL strings.
  const url = typeof first === 'string' ? first : first?.url;
  if (typeof url !== 'string' || !url) {
    throw Object.assign(new Error('zipline returned no url'), { code: 'PROVIDER_ERROR' });
  }
  // v4 responses carry the file id — the delete handle. v3 responses are bare
  // URL strings with no id, so a v3 upload is simply not deletable (no ref).
  const ref = typeof first === 'object' && typeof first?.id === 'string' ? first.id : undefined;
  return { url: toRawUrl(url), ...(ref ? { ref } : {}) };
}

/** Delete a file by the id upload() captured. Zipline v4's delete route accepts
 *  the file id (or name) in the path; a 404 means it's already gone, which is
 *  the outcome the caller wanted. */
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
