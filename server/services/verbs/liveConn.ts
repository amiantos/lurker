// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import ircManager from '../irc/ircManager.js';
import type { IrcConnection } from '../irc/ircConnection.js';

// A dropped network keeps its IrcConnection through reconnect backoff, and
// irc-framework's write() then drops the line silently, so getConnection() is
// not enough for a write. Reads of last-known state skip this gate.
// The test lives on ircManager: the send path needs it too and cannot import
// this module without a cycle.
export function writableConnection(userId: number, networkId: number): IrcConnection | null {
  return ircManager.writableConnection(userId, networkId);
}
