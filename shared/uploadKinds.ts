// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

/**
 * The kinds the uploads browser filters by (#547). Shared so the server's WHERE clause
 * and the client's optimistic insert cannot drift. Derived from the mime, never stored.
 */
export const UPLOAD_KINDS = ['image', 'video', 'audio', 'text'] as const;
export type UploadKind = (typeof UPLOAD_KINDS)[number];

export function isUploadKind(value: unknown): value is UploadKind {
  return typeof value === 'string' && (UPLOAD_KINDS as readonly string[]).includes(value);
}

/**
 * Mimes a kind covers that its `<kind>/` prefix does not. JSON is text but IANA
 * registers it as `application/json` (#788).
 */
const EXTRA_MIMES: Partial<Record<UploadKind, readonly string[]>> = {
  text: ['application/json'],
};

export function extraMimesForKind(kind: UploadKind): readonly string[] {
  return EXTRA_MIMES[kind] ?? [];
}

export function mimeMatchesKind(mime: string | null | undefined, kind: UploadKind): boolean {
  const m = mime || '';
  return m.startsWith(`${kind}/`) || extraMimesForKind(kind).includes(m);
}
