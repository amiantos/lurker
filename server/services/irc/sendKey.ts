// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The idempotency key of the chat line being sent, for the length of the
// synchronous send. A line sent under one is announced as pending whether or
// not it waits (ircConnection.holdSend), so the client that shows it dimmed
// from the keypress knows when its row has landed. Ambient and not a
// parameter: the send path forks (FiSH, multiline, notices moved to the server
// buffer) and every fork ends in holdSend.

// A UUID is 36. Longer is not ours.
const MAX_KEY_LENGTH = 128;

let current: string | undefined;

export function sendKeyOf(value: unknown): string | undefined {
  return typeof value === 'string' && value && value.length <= MAX_KEY_LENGTH ? value : undefined;
}

export function withSendKey<T>(key: string | undefined, fn: () => T): T {
  const was = current;
  current = key;
  try {
    return fn();
  } finally {
    current = was;
  }
}

export function currentSendKey(): string | undefined {
  return current;
}
