// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// RFC 2812 nick alphabet, plus '-', which effectively every ircd allows.
const DISALLOWED = /[^A-Za-z0-9[\]\\`_^{|}-]/g;

// RFC 2812 forbids a leading digit or hyphen; a leading digit earns a 432
// ERR_ERRONEUSNICKNAME at registration.
const BAD_LEADING = /^[\d-]+/;

// The real NICKLEN (often 9 to 30) is unknown before connecting. This only seeds an
// editable field.
const MAX_SEED_LENGTH = 16;

// Hosted accounts are provisioned as `acct-<id>` (shared/ident.ts), not a chosen name.
// Hosted only: a self-hosted user may be called acct-2.
const HOSTED_ACCOUNT = /^acct-\d+$/;
const HOSTED_SEED = 'Guest';

// Returns '' when nothing usable survives (an all-emoji username).
export function nickFromUsername(
  username: string | undefined | null,
  { hosted = false }: { hosted?: boolean } = {},
): string {
  if (hosted && HOSTED_ACCOUNT.test((username ?? '').trim())) return HOSTED_SEED;
  return (username ?? '')
    .replace(DISALLOWED, '')
    .replace(BAD_LEADING, '')
    .slice(0, MAX_SEED_LENGTH);
}
