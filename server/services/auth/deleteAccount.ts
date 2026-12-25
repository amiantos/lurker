// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { deleteUser } from '../../db/users.js';
import { dccPathsOwnedBy } from '../../db/dccFiles.js';
import { removeDccFilesOf } from '../dcc/dccPaths.js';
import ircManager from '../irc/ircManager.js';

/**
 * IRC connections go first: an event persisted after the delete crashes the
 * process on a FOREIGN KEY violation in messages.network_id. DCC paths (#1152)
 * are read before the delete, while the rows naming them exist, and removed
 * after it, so a failed delete loses nothing.
 */
export function deleteAccount(user: { id: number; username: string }, reason: string): void {
  ircManager.disposeUser(user.id, reason);
  const dccPaths = dccPathsOwnedBy(user.id);
  deleteUser(user.id);
  removeDccFilesOf(user.username, dccPaths);
}
