// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Copy, then show a transient confirmation. `key` lets a list share one
// instance: only the row whose key was copied shows it.

import { getCurrentInstance, onBeforeUnmount, ref, computed } from 'vue';

const RESET_MS = 1500;

export type CopyKey = string | number;

export function useCopyFeedback(resetMs = RESET_MS) {
  const copiedKey = ref<CopyKey | null>(null);
  const copied = computed(() => copiedKey.value !== null);
  let timer: ReturnType<typeof setTimeout> | null = null;

  async function copy(text: string, key: CopyKey = 'default'): Promise<boolean> {
    try {
      await navigator.clipboard.writeText(text);
    } catch (_) {
      // The Clipboard API can reject without a user gesture and is absent outside
      // secure contexts (LAN dev mode serves plain HTTP).
      return false;
    }
    copiedKey.value = key;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      copiedKey.value = null;
      timer = null;
    }, resetMs);
    return true;
  }

  function isCopied(key: CopyKey = 'default'): boolean {
    return copiedKey.value === key;
  }

  function reset(): void {
    if (timer) clearTimeout(timer);
    timer = null;
    copiedKey.value = null;
  }

  // Vue warns on a lifecycle hook with no component instance (unit tests).
  if (getCurrentInstance()) {
    onBeforeUnmount(() => {
      if (timer) clearTimeout(timer);
    });
  }

  return { copiedKey, copied, copy, isCopied, reset };
}
