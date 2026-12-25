// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Argument parsing for tools/recovery-link.ts, kept pure so it can be tested.

export interface RecoveryLinkArgs {
  username: string | null;
  origin: string;
  /** Set when the arguments are unusable; the caller prints it and exits 1. */
  error: string | null;
}

export function parseRecoveryLinkArgs(
  argv: readonly string[],
  env: { WEBAUTHN_ORIGIN?: string } = {},
): RecoveryLinkArgs {
  const inlineUrl = argv.find((a) => a.startsWith('--url='));
  const urlIndex = argv.indexOf('--url');

  // Without the guard urlIndex is -1 and argv[0], the username, is read as the
  // origin.
  const spacedValue = urlIndex === -1 ? null : (argv[urlIndex + 1] ?? null);
  const originArg = inlineUrl ? inlineUrl.slice('--url='.length) : spacedValue;

  if ((inlineUrl || urlIndex !== -1) && !originArg) {
    return {
      username: null,
      origin: '',
      error: '--url needs a value, e.g. --url https://lurker.example.com',
    };
  }

  // With --url=… there is no separate value slot; skipping one would drop the
  // username.
  const skipIndex = urlIndex === -1 ? -1 : urlIndex + 1;
  const username = argv.filter((a, i) => !a.startsWith('--') && i !== skipIndex)[0] ?? null;

  const origin = (originArg || (env.WEBAUTHN_ORIGIN || '').split(',')[0] || '').trim();
  if (username && !origin) {
    return {
      username,
      origin: '',
      error:
        'No base URL: pass --url https://lurker.example.com, or set WEBAUTHN_ORIGIN in the environment.',
    };
  }
  // Trailing slashes would double up against the /recover/ path.
  return { username, origin: origin.replace(/\/+$/, ''), error: null };
}
