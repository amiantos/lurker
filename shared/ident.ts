// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Derives the ident the built-in identd reports. Members of an instance share
// one IP, so the ident comes from the Lurker account and is never user-chosen,
// or one member could wear another's ident (#643).
//
// Node edition uses the control-plane account id, not the cell-local user id,
// so the ident survives a cell move and is unique fleet-wide; the override is
// ignored there for the same reason.
//
// Standalone derived idents can collide (truncation, stripped leading
// punctuation). They are not disambiguated: bans are keyed on the ident, so it
// must not change when another account signs up. The admin API refuses to
// create a collision.
//
// The guarantee covers only what the identd answers. USER still carries the
// per-network username, which an ircd shows with a `~` prefix when no ident
// lookup completes.

/** Most ircds truncate longer values. */
export const MAX_IDENT_LENGTH = 16;

const NON_IDENT_CHARS = /[^A-Za-z0-9._-]/g;
// Usernames may start with '-', '.' or '_'. A leading '-' reads as a flag to
// downstream tooling and some ircds reject it.
const LEADING_NON_ALNUM = /^[._-]+/;

export function sanitizeIdent(value: string): string {
  return value
    .replace(NON_IDENT_CHARS, '')
    .replace(LEADING_NON_ALNUM, '')
    .slice(0, MAX_IDENT_LENGTH);
}

// Rejects an admin's override instead of reshaping it as sanitizeIdent would.
// Invariant: every deriveIdent() result also satisfies this.
export function isValidIdentOverride(value: string): boolean {
  return new RegExp(`^[A-Za-z0-9][A-Za-z0-9._-]{0,${MAX_IDENT_LENGTH - 1}}$`).test(value);
}

export function deriveIdent(opts: {
  nodeMode: boolean;
  accountUsername: string;
  /** Admin-set per-account override (users.ident). Standalone only. */
  accountIdent?: string | null;
}): string {
  if (opts.nodeMode) {
    const m = /^acct-(\d+)$/.exec(opts.accountUsername.trim());
    if (m) return sanitizeIdent(`lu${m[1]}`);
    // An account not provisioned by the control plane, e.g. the cell's own admin.
    return sanitizeIdent(opts.accountUsername) || 'user';
  }
  return (
    sanitizeIdent((opts.accountIdent || '').trim()) || sanitizeIdent(opts.accountUsername) || 'user'
  );
}
