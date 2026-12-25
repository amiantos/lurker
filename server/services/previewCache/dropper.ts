// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The hosted backend (CP #63): bytes are POSTed to the operator-run dropper and
// browsers read them directly from the CDN. The cell holds only an upload key.
//
// Every cell computes the same `byteCacheKey` for a URL, so the cache is shared
// fleet-wide and a re-store is an idempotent overwrite.
//
// The object carries only Content-Type, Content-Disposition and Cache-Control;
// nosniff and the CSP sandbox are not expressible, so the bound is the dropper's
// image-only, signature-verified allowlist.

import { fileSource } from '../uploadProviders/source.js';
import { postMultipart, isOk, jsonBody, type StreamPart } from '../uploadProviders/multipart.js';
import { USER_AGENT } from '../../utils/userAgent.js';
import { warnOnce } from './inflight.js';
import { openStagedRemoteWrite, type RemoteWriter } from './remoteWrite.js';
import { readRemote, type S3Read } from './s3.js';
import type { DropperCacheConfig } from './config.js';

/** `publicBaseUrl` already holds the key prefix and the key is a hex digest, so
 *  no percent-encoding is needed. */
export function publicDropperUrl(cfg: DropperCacheConfig, key: string): string {
  return `${cfg.publicBaseUrl}/${key}`;
}

/**
 * Also the cold probe: `lookup` calls this on an index miss, so most answers are
 * 404. Only a genuine 404 means gone; every other failure is a miss.
 *
 * `accept-encoding: identity` because a CDN that compressed the response would
 * make Content-Length the wire size, defeating `readRemote`'s bound and the
 * index row's size check.
 */
export async function readDropper(
  cfg: DropperCacheConfig,
  key: string,
  maxBytes: number,
): Promise<S3Read> {
  const url = publicDropperUrl(cfg, key);
  // HEAD first, GET only for an object the HEAD found: the CDN caches a GET's 404
  // (and tells clients to, for 4 h), so a cold probe would poison the URL the
  // store then mints. Its cache key ignores the query string, so a varied query
  // does not avoid that. A HEAD's 404 is not cached. For the same reason a non-404
  // failure is an error, not a cue to try the GET.
  // One deadline for both requests, so a slow edge cannot hold a `mediaPool` slot
  // for twice the 30 s its sizing assumes.
  const signal = AbortSignal.timeout(30_000);
  try {
    const head = await fetch(url, {
      method: 'HEAD',
      headers: { 'accept-encoding': 'identity' },
      signal,
    });
    if (head.status === 404) return { kind: 'missing' };
    if (!head.ok) {
      // An edge that refuses HEAD turns every read into a silent miss.
      warnOnce(`CDN answered a HEAD with ${head.status}; reading stored previews needs HEAD`);
      return { kind: 'error' };
    }
  } catch {
    return { kind: 'error' };
  }
  return readRemote(url, { 'accept-encoding': 'identity' }, maxBytes, signal);
}

/**
 * Same protocol as the upload driver, down to the User-Agent, so fleet logs can
 * attribute the traffic.
 */
export async function openDropperWrite(
  cfg: DropperCacheConfig,
  key: string,
): Promise<RemoteWriter | null> {
  return openStagedRemoteWrite(
    cfg.stagingDir,
    key,
    'dropper',
    async (stagedPath, size, contentType) => {
      const source = fileSource(stagedPath, size);
      const parts: StreamPart[] = [
        // The text part goes first, so the dropper's multipart parser has the
        // key in req.body by the time the file lands.
        { name: 'key', value: key },
        { name: 'file', filename: key, contentType, source },
      ];
      // postMultipart's default timeout is 60 s.
      const resp = await postMultipart(`${cfg.url}/api/previews`, parts, {
        headers: { Authorization: `Bearer ${cfg.apiKey}`, 'User-Agent': USER_AGENT },
      });
      if (!isOk(resp)) {
        warnOnce(`dropper refused a store: ${resp.status} ${resp.text.slice(0, 200)}`);
        return false;
      }
      // The dropper's answer is the only check on the URL layout: on a mismatch
      // (a KEY_PREFIX there, a wrong PUBLIC_BASE_URL here) every store would
      // succeed while every minted URL 404s. Not recording the row keeps the
      // proxy fallback serving readers.
      const body = jsonBody(resp) as { url?: unknown } | null;
      const expected = publicDropperUrl(cfg, key);
      if (!body || body.url !== expected) {
        warnOnce(
          `dropper stored at "${body && typeof body.url === 'string' ? body.url : '<no url>'}" ` +
            `but this cell would mint "${expected}" — URL layout mismatch, not recording the store.`,
        );
        return false;
      }
      return true;
    },
  );
}
