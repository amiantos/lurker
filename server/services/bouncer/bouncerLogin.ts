// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Bouncer login: the account password or a read-write API token. The FILEHOST
// upload route checks the same credentials, as its spec requires.

import { findUserByUsername, getPasswordHash } from '../../db/users.js';
import type { User } from '../../db/users.js';
import { verifyPassword, hashPassword } from '../auth/password.js';
import { hashToken, findActiveByHash, touchLastUsed } from '../../db/apiTokens.js';

// Used only to equalize login latency. Computed lazily, so a disabled bouncer
// costs no startup scrypt.
let timingDummyHash: string | null = null;
function timingEqualizerHash(): string {
  if (timingDummyHash === null) timingDummyHash = hashPassword('lurker-bouncer-timing-equalizer');
  return timingDummyHash;
}

/** The account a password or read-write API token opens, with the token's id
 *  (null for the password), so revoking the token can close what it opened. */
export function verifyBouncerLogin(
  username: string,
  secret: string,
): { user: User; apiTokenId: number | null } | null {
  const user = findUserByUsername(username);
  const storedHash = user ? getPasswordHash(user.id) : null;
  // Exactly one scrypt on every path, so latency can't reveal whether the
  // username exists: verifyPassword(_, null) returns instantly.
  const passwordOk = verifyPassword(secret, storedHash ?? timingEqualizerHash());
  if (!user) return null;
  if (passwordOk && storedHash) return { user, apiTokenId: null };
  const token = findActiveByHash(hashToken(secret));
  if (token && token.userId === user.id && token.scope === 'read-write') {
    touchLastUsed(token.id);
    return { user, apiTokenId: token.id };
  }
  return null;
}
