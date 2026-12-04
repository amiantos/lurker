// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { onBeforeUnmount, onMounted } from 'vue';
import { overlayOpened } from '../lib/overlayHistory.js';

/**
 * While this component is mounted, the back button closes it rather than
 * leaving the page beneath (#870, lib/overlayHistory.ts). `close` is what the
 * component's own close button does.
 */
export function useBackCloses(close: () => void): void {
  let closed: (() => void) | null = null;
  onMounted(() => {
    closed = overlayOpened(close);
  });
  onBeforeUnmount(() => {
    closed?.();
    closed = null;
  });
}
