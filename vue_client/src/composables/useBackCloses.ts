// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { onBeforeUnmount, onMounted } from 'vue';
import { overlayOpened } from '../lib/overlayHistory.js';
import { useViewport } from './useViewport.js';

/**
 * While this component is mounted, the back button closes it rather than
 * leaving the page beneath (#870, lib/overlayHistory.ts). `close` is what the
 * component's own close button does.
 *
 * Phones only. There the sheet covers the screen and back is how one is
 * dismissed; on a desktop the page behind stays in view and the browser's back
 * button is still about that page.
 */
export function useBackCloses(close: () => void): void {
  const { isMobile } = useViewport();
  let closed: (() => void) | null = null;
  onMounted(() => {
    if (isMobile.value) closed = overlayOpened(close);
  });
  onBeforeUnmount(() => {
    closed?.();
    closed = null;
  });
}
