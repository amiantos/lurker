// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Trusted browser origins from CORS_ORIGIN (comma-separated), shared by the HTTP
// CORS layer and the WebSocket upgrade check. Entries are normalized to URL
// origins: a browser's Origin header never has a path or trailing slash.

const DEFAULT_ORIGIN = 'https://irc.local.bradroot.me:5173';

// An unparseable entry is dropped: it could never equal a browser Origin.
export function allowedBrowserOrigins(): string[] {
  const raw = process.env.CORS_ORIGIN || DEFAULT_ORIGIN;
  const origins = new Set<string>();
  for (const entry of raw.split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    try {
      origins.add(new URL(trimmed).origin);
    } catch {
      /* not a URL */
    }
  }
  return [...origins];
}

// A missing or unparseable origin is never allowed here; callers decide what an
// absent Origin means.
export function isAllowedBrowserOrigin(origin: string | undefined): boolean {
  if (!origin) return false;
  let normalized: string;
  try {
    normalized = new URL(origin).origin;
  } catch {
    return false;
  }
  return allowedBrowserOrigins().includes(normalized);
}
