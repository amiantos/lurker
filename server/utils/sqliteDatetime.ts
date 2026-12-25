// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// SQLite's datetime('now') is 'YYYY-MM-DD HH:MM:SS' in UTC with no zone marker.
// Returns ISO 8601, or null for a value that is not a datetime.
export function sqliteUtcToIso(stored: string | null | undefined): string | null {
  if (!stored) return null;
  const iso = stored.replace(' ', 'T') + 'Z';
  return Number.isNaN(new Date(iso).getTime()) ? null : iso;
}
