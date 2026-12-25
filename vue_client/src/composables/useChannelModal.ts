// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Which channel's settings modal is open (#727). Module-level so every entry
// point opens the one modal the chat view mounts, for any channel, not only the active one.

import { ref } from 'vue';

export interface OpenChannel {
  networkId: number;
  target: string;
}

const current = ref<OpenChannel | null>(null);

export function useChannelModal() {
  function open(networkId: number, target: string): void {
    current.value = { networkId, target };
  }
  function close(): void {
    current.value = null;
  }
  return { current, open, close };
}
