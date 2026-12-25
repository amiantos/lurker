// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { onBeforeUnmount, onMounted } from 'vue';
import { overlayOpened } from '../lib/overlayHistory.js';

/** While mounted, the back button closes this component instead of leaving the page (#870). */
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
