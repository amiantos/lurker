// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// S3-compatible driver (R2, MinIO, Garage, AWS S3), SigV4 signed with node crypto.
// Requests are path-style: virtual-host style needs wildcard DNS that self-hosted
// MinIO rarely has. The secret key never reaches a URL, header, log or error.

import { createHash, createHmac, randomBytes } from 'node:crypto';
import { USER_AGENT } from '../../utils/userAgent.js';
import { storedContentType } from '../media/contentClass.js';
import { putSource, isOk } from './multipart.js';
import { hashOf, type UploadSource } from './source.js';
import type { ConfigField, DriverCapabilities, UploadMeta, UploadResult } from './types.js';
import { capText } from '../../utils/capText.js';

export const driver = 's3';
export const label = 'S3 / R2';
export const capabilities: DriverCapabilities = {
  creatable: true,
  storesRemotely: true,
  supportsDelete: true,
  mintsKeys: true,
  acceptsContentClasses: ['image', 'text', 'media'],
  selfHostOnly: true,
};
export const configSchema: ConfigField[] = [
  {
    key: 'endpoint',
    label: 'S3 endpoint',
    type: 'string',
    required: true,
    default: '',
    description:
      'Bucket API endpoint: https://<account-id>.r2.cloudflarestorage.com for R2, or your MinIO/Garage URL. Path-style, so no wildcard DNS needed.',
  },
  {
    key: 'region',
    label: 'S3 region',
    type: 'string',
    required: false,
    default: '',
    description: 'Signing region. Blank = "auto" (R2, MinIO); AWS needs the real bucket region.',
  },
  {
    key: 'bucket',
    label: 'S3 bucket',
    type: 'string',
    required: true,
    default: '',
    description: 'Bucket name uploads are written into.',
  },
  {
    key: 'access_key_id',
    label: 'S3 access key ID',
    type: 'string',
    required: true,
    default: '',
    description: 'Access key ID for a credential with write access to the bucket.',
  },
  {
    key: 'secret_access_key',
    label: 'S3 secret access key',
    type: 'secret',
    required: true,
    default: '',
    description: 'Secret access key paired with the access key ID.',
  },
  {
    key: 'public_base_url',
    label: 'S3 public base URL',
    type: 'string',
    required: true,
    default: '',
    description:
      'Public URL prefix the object is reachable under — an R2 public bucket domain, a CDN, or a reverse-proxied MinIO bucket. The key is appended to this.',
  },
  {
    key: 'key_prefix',
    label: 'S3 key prefix',
    type: 'string',
    required: false,
    default: '',
    description:
      'Optional folder prefix for objects (e.g. lurker). Unsafe characters are stripped.',
  },
];

function sha256hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

// Keys use only URL-unreserved characters plus '/', so neither the canonical
// request nor the public URL needs percent-encoding.
export function sanitizeSegment(s: string): string {
  return s.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 64);
}

export function buildObjectKey(
  filename: string,
  { kind, prefix }: { kind?: string; prefix?: string } = {},
): string {
  const dotIdx = filename.lastIndexOf('.');
  const rawExt = dotIdx > 0 ? filename.slice(dotIdx + 1).toLowerCase() : '';
  const ext = /^[a-z0-9]{1,8}$/.test(rawExt) ? rawExt : 'bin';
  const idPart = randomBytes(6).toString('base64url');
  const segments: string[] = [];
  // Dot-only segments are dropped: a proxy serving the bucket may normalize '..'.
  const pushClean = (part: string) => {
    const clean = sanitizeSegment(part);
    if (clean && !/^\.+$/.test(clean)) segments.push(clean);
  };
  if (prefix) for (const part of prefix.split('/')) pushClean(part);
  if (kind) pushClean(kind);
  segments.push(`${idPart}.${ext}`);
  return segments.join('/');
}

export interface SignedRequest {
  url: string;
  headers: Record<string, string>;
}

/** `immutable` is safe: `buildObjectKey` mints a random id per object, so a key
 *  never denotes different bytes. */
const UPLOAD_CACHE_CONTROL = 'public, max-age=31536000, immutable';

/** Builds a SigV4-signed request for one object. Pure given `now`. */
export function signObjectRequest(
  {
    method,
    endpoint,
    bucket,
    key,
    payload = Buffer.alloc(0),
    payloadHash: precomputedHash,
    contentType,
    cacheControl = UPLOAD_CACHE_CONTROL,
    contentDisposition,
    region,
    accessKeyId,
    secretAccessKey,
  }: {
    method: 'GET' | 'PUT' | 'DELETE';
    endpoint: string;
    bucket: string;
    key: string;
    payload?: Buffer;
    // Hex sha256 of the body, for a payload streamed from disk rather than held
    // in memory.
    payloadHash?: string;
    contentType?: string;
    // The preview byte cache keys by URL, so one key can point at different bytes
    // over time and must not be signed `immutable`: browsers read the object
    // directly, and a cached copy would outlive the bucket lifecycle rule.
    cacheControl?: string;
    // Stored on the object and replayed by S3 on every GET.
    contentDisposition?: string;
    region: string;
    accessKeyId: string;
    secretAccessKey: string;
  },
  now: Date = new Date(),
): SignedRequest {
  const base = endpoint.replace(/\/+$/, '');
  const url = new URL(`${base}/${bucket}/${key}`);
  const host = url.host;
  const path = url.pathname;

  const amzDate = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');
  const dateStamp = amzDate.slice(0, 8);
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const payloadHash = precomputedHash ?? sha256hex(payload);

  // Signed headers, sorted by lowercase name. Everything a store may validate is
  // signed, cache-control included.
  const headers: Record<string, string> = {
    host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  if (method === 'PUT') {
    headers['cache-control'] = cacheControl;
    headers['content-type'] = contentType || 'application/octet-stream';
    if (contentDisposition) headers['content-disposition'] = contentDisposition;
  }
  const signedHeaderNames = Object.keys(headers).sort();
  const canonicalHeaders = signedHeaderNames.map((h) => `${h}:${headers[h].trim()}\n`).join('');
  const signedHeaders = signedHeaderNames.join(';');

  const canonicalRequest = [method, path, '', canonicalHeaders, signedHeaders, payloadHash].join(
    '\n',
  );

  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonicalRequest)].join('\n');

  const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, 's3');
  const kSigning = hmac(kService, 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex');

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return {
    url: url.toString(),
    headers: { ...headers, authorization, 'User-Agent': USER_AGENT },
  };
}

function requireField(config: Record<string, string>, field: string): string {
  const value = (config[field] || '').trim();
  if (!value) {
    throw Object.assign(new Error(`s3 uploader requires ${field}`), { code: 'PROVIDER_CONFIG' });
  }
  return value;
}

export async function upload(
  source: UploadSource,
  { filename, mime, kind, onProgress }: UploadMeta,
  config: Record<string, string> = {},
): Promise<UploadResult> {
  const endpoint = requireField(config, 'endpoint');
  const bucket = requireField(config, 'bucket');
  const accessKeyId = requireField(config, 'access_key_id');
  const secretAccessKey = requireField(config, 'secret_access_key');
  const publicBase = requireField(config, 'public_base_url');
  // R2 requires the literal "auto"; MinIO accepts any region.
  const region = (config.region || '').trim() || 'auto';

  const key = buildObjectKey(filename, { kind, prefix: config.key_prefix });
  // SigV4 signs the payload hash, so the bytes are streamed twice: hash, then send.
  const payloadHash = await hashOf(source);
  const signed = signObjectRequest({
    method: 'PUT',
    endpoint,
    bucket,
    key,
    payloadHash,
    // The bucket replays this header verbatim, and a bare `text/plain` is decoded
    // as Latin-1 by browsers (#788). Only for a header written here: the dropper
    // driver posts `mime` as its multipart claim, matched against bare types.
    contentType: storedContentType(mime),
    region,
    accessKeyId,
    secretAccessKey,
  });

  // Progress counts the send pass only; counting the hash pass would run the bar twice.
  const resp = await putSource(signed.url, source, { headers: signed.headers, onProgress });

  if (!isOk(resp)) {
    const text = capText(resp.text, 200);
    throw Object.assign(new Error(`s3 upload failed: ${resp.status} ${text}`), {
      code: resp.status === 401 || resp.status === 403 ? 'PROVIDER_AUTH' : 'PROVIDER_ERROR',
    });
  }
  return { url: `${publicBase.replace(/\/+$/, '')}/${key}`, ref: key };
}

/** S3 DeleteObject is idempotent (204 for a missing key), so a 404 is not
 *  treated as success: it means the request never reached a real DeleteObject
 *  handler (wrong endpoint or bucket), and swallowing it would drop the record
 *  while the object lives on. */
async function deleteObject(ref: string, config: Record<string, string> = {}): Promise<void> {
  const endpoint = requireField(config, 'endpoint');
  const bucket = requireField(config, 'bucket');
  const accessKeyId = requireField(config, 'access_key_id');
  const secretAccessKey = requireField(config, 'secret_access_key');
  const region = (config.region || '').trim() || 'auto';

  const signed = signObjectRequest({
    method: 'DELETE',
    endpoint,
    bucket,
    key: ref,
    region,
    accessKeyId,
    secretAccessKey,
  });

  const resp = await fetch(signed.url, {
    method: 'DELETE',
    headers: signed.headers,
    signal: AbortSignal.timeout(60_000),
  });
  if (!resp.ok) {
    const text = capText(await resp.text(), 200);
    throw Object.assign(new Error(`s3 delete failed: ${resp.status} ${text}`), {
      code: resp.status === 401 || resp.status === 403 ? 'PROVIDER_AUTH' : 'PROVIDER_ERROR',
    });
  }
}

export { deleteObject as delete };
