// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

const TRUTHY = new Set(['1', 'true', 'yes', 'on']);

/** Unset, empty and unrecognised values are false: every flag read this way is an opt-in. */
export function parseTruthyEnv(raw: string | undefined): boolean {
  return TRUTHY.has((raw ?? '').trim().toLowerCase());
}
