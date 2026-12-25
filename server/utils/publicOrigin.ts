// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type { Request } from 'express';

// The origin for absolute URLs (upload links, OAuth discovery). Forwarding headers are read
// here instead of through a global `trust proxy`.

// A forwarding header may be a list ("proto1, proto2"); take the first hop.
function firstHeaderValue(v: unknown): string {
  return String(v ?? '')
    .split(',')[0]
    .trim();
}

// hostname[:port] or [ipv6][:port]. Anything else could let a spoofed header inject a path
// or scheme into the built URL.
const HOST_RE = /^[A-Za-z0-9.\-:[\]]+$/;

/** The origin the request arrived on, or '' when the Host header is unusable. */
export function requestOrigin(req: Request): string {
  // Only http and https are accepted, so a spoofed X-Forwarded-Proto never reaches the built URL.
  const rawProto = firstHeaderValue(req.headers['x-forwarded-proto']) || req.protocol;
  const proto = rawProto === 'http' || rawProto === 'https' ? rawProto : 'https';
  const rawHost = firstHeaderValue(req.headers['x-forwarded-host']) || req.get('host') || '';
  const host = HOST_RE.test(rawHost) ? rawHost : '';
  return host ? `${proto}://${host}` : '';
}

/** PUBLIC_BASE_URL, trimmed, without a trailing slash. '' when unset. */
export function configuredBaseUrl(): string {
  return (process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
}

/** PUBLIC_BASE_URL, else the request origin, without a trailing slash. '' if neither is usable. */
export function publicBaseUrl(req: Request): string {
  return configuredBaseUrl() || requestOrigin(req).replace(/\/+$/, '');
}
