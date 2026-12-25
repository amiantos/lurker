// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Whether sending re-pins the message list to the bottom (#628). A detached buffer re-pins
// regardless of chat.keep_position_on_send: live events are held out of its slice, so the sent
// message is not loaded there. The caller also reattaches to live for the same reason.
export function shouldRepinOnSend(opts: { keepPosition: boolean; detached: boolean }): boolean {
  return !opts.keepPosition || opts.detached;
}
