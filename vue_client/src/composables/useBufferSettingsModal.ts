// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Which buffer's settings modal is open (#1768). Module-level, as
// useChannelModal is: the buffer and network menus open the one modal the chat
// view mounts, for any buffer.

import { ref } from 'vue';

export type BufferSettingsTab = 'buffer' | 'network';

export interface OpenBufferSettings {
  // Null on the system buffer, which is on no network.
  networkId: number | null;
  bufferId: number | null;
  tab: BufferSettingsTab;
}

const current = ref<OpenBufferSettings | null>(null);

export function useBufferSettingsModal() {
  function open(
    networkId: number | null,
    bufferId: number | null | undefined,
    tab: BufferSettingsTab = 'buffer',
  ): void {
    if (networkId == null && bufferId == null) return;
    current.value = { networkId, bufferId: bufferId ?? null, tab };
  }
  function close(): void {
    current.value = null;
  }
  return { current, open, close };
}
