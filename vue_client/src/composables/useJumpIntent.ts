// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type { JumpPayload } from './useChatBootstrap.js';

// ToastContainer is mounted outside the chat shells that own the jump machinery,
// so it emits here and the active shell performs the jump (#444).
type JumpIntentListener = (payload: JumpPayload) => void;

const listeners = new Set<JumpIntentListener>();

export function emitJumpIntent(payload: JumpPayload): void {
  for (const listener of listeners) {
    try {
      listener(payload);
    } catch (_) {
      // A throwing listener must not stop the others.
    }
  }
}

export function onJumpIntent(listener: JumpIntentListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
