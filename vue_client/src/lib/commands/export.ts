// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// `/export` (#1335): which logs it asks for.

export type ExportScope = 'buffer' | 'network' | 'all';

/** Null for an unknown argument, which the caller answers with usage. */
export function parseExportScope(argLine: string): ExportScope | null {
  const arg = argLine.trim().toLowerCase();
  if (!arg) return 'buffer';
  if (arg === 'network' || arg === 'net') return 'network';
  if (arg === 'all') return 'all';
  return null;
}
