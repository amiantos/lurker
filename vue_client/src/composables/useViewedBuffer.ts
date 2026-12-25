// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The buffer key (`networkId::target`) whose message list is on screen, set by
// MessageList while mounted; null otherwise. Unlike networks.activeKey, which
// lingers on the last-opened buffer across route and mobile-screen changes.
let viewedBufferKey: string | null = null;

export function setViewedBuffer(key: string | null): void {
  viewedBufferKey = key;
}

export function viewedBuffer(): string | null {
  return viewedBufferKey;
}
