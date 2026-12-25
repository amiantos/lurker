// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Where `/jitsi` starts a call (#527). Base URL precedence: the user's
// `chat.jitsi_url`, the instance's `jitsiUrl`, then the public server.

export const DEFAULT_JITSI_URL = 'https://meet.jit.si';

/**
 * http(s), no trailing slash. Null for anything else: an empty value,
 * credentials, or a query or fragment, which a room name cannot be appended to.
 */
export function normalizeJitsiBase(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password || url.search || url.hash) return null;
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/**
 * Null when the user named a server that is not a usable URL: a posted link
 * cannot be unsent, so there is no fallback.
 */
export function jitsiRoomUrl(
  roomId: string,
  userBase: unknown,
  instanceBase: string | null,
): string | null {
  const named = typeof userBase === 'string' && userBase.trim() !== '';
  const own = normalizeJitsiBase(userBase);
  if (named && !own) return null;
  const base = own ?? normalizeJitsiBase(instanceBase) ?? DEFAULT_JITSI_URL;
  return `${base}/lurker-${roomId}`;
}
