// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

/**
 * Correlates a client request with the server's asynchronous answers (a message
 * ACK, upload progress, #545). Not a security token.
 *
 * `crypto.randomUUID` exists only in secure contexts; LAN dev mode
 * (VITE_LAN_HOST) serves plain HTTP, hence the fallback.
 */
export function makeClientId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
