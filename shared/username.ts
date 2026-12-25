// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Account username rules, shared by signup/auth and the orchestrator's node
// provisioning API.

export const MAX_USERNAME_LENGTH = 64;

// No spaces: the name also feeds the identd ident (shared/ident.ts). Callers enforce
// case-insensitive uniqueness.
const USERNAME_CHARS_SOURCE = '[A-Za-z0-9_.\\-]+';
const USERNAME_CHARS = new RegExp(`^${USERNAME_CHARS_SOURCE}$`);

// For the signup forms' `pattern` attribute. Allows outer whitespace because the
// browser tests the raw field value while the server trims first.
export const USERNAME_PATTERN = `\\s*${USERNAME_CHARS_SOURCE}\\s*`;

// A payload sanity bound, not a username rule. Early accounts seeded through
// INITIAL_USERNAME were never validated and there is no rename route, so login
// cannot enforce a charset or the creation length cap.
const MAX_SUBMITTED_USERNAME_LENGTH = 512;

function inBounds(name: unknown): string | null {
  if (typeof name !== 'string') return null;
  const trimmed = name.trim();
  if (trimmed.length < 1 || trimmed.length > MAX_USERNAME_LENGTH) return null;
  return trimmed;
}

export function isValidUsername(name: unknown): boolean {
  const trimmed = inBounds(name);
  return trimmed !== null && USERNAME_CHARS.test(trimmed);
}

export function isValidLoginUsername(name: unknown): boolean {
  if (typeof name !== 'string') return false;
  const trimmed = name.trim();
  return trimmed.length >= 1 && trimmed.length <= MAX_SUBMITTED_USERNAME_LENGTH;
}

/**
 * Why an existing username could not be created today, or null if it could.
 * Drives the boot report of grandfathered accounts.
 */
export function nonConformingReason(name: string): string | null {
  if (isValidUsername(name)) return null;
  const trimmed = typeof name === 'string' ? name.trim() : '';
  // Reports every applicable reason. Length is checked on its own because an
  // unvalidated legacy row can exceed the cap.
  const reasons: string[] = [];
  if (trimmed.length < 1) reasons.push('is blank');
  if (trimmed.length > MAX_USERNAME_LENGTH) {
    reasons.push(`is longer than ${MAX_USERNAME_LENGTH} characters`);
  }
  if (/ /.test(trimmed)) reasons.push('contains a space');
  else if (/\s/.test(trimmed)) reasons.push('contains whitespace');
  if (trimmed.replace(/\s/g, '') !== '' && !USERNAME_CHARS.test(trimmed.replace(/\s/g, ''))) {
    reasons.push('contains characters no longer allowed');
  }
  return reasons.length > 0 ? reasons.join(' and ') : 'is not valid under the current rules';
}
